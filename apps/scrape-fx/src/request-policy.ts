import {
  Clock,
  Context,
  Cron,
  Deferred,
  Duration,
  Effect,
  Layer,
  Metric,
  Random,
  Ref,
  Schedule,
  Semaphore
} from "effect"
import { RateLimiter } from "effect/persistence"
import * as config from "./config.ts"
import { ScrapeError } from "./errors.ts"
import {
  heldTime,
  increment,
  measured,
  pausedTime,
  pauses,
  requests,
  retryAfterHolds,
  sessionChecks
} from "./monitoring.ts"
import { PageSource } from "./page-source.ts"
import { Session } from "./session.ts"

/** The failures worth another attempt: a timeout, a network error, a 5xx, a 429. */
const TEMPORARY: ReadonlySet<string> = new Set(["timeout", "network-error", "server-error", "too-many-requests"])

const isTemporary = (error: ScrapeError) => TEMPORARY.has(error.mode)

/**
 * The failures that pause every request: a WAF challenge, throttling, a
 * request out of attempts (a temporary failure after the last: the old app
 * restarted on it too, `old-scraper:apps/scrape/src/failure.ts`), and `paused`, the
 * policy's own, for a request that found a pause under way.
 */
const PAUSES: ReadonlySet<string> = new Set(["waf-challenge", "throttled", "paused", ...TEMPORARY])

/**
 * `error`, with `detail` instead of its own, and `mode` if given; its
 * `retryAfter` kept only if `keepRetryAfter` (a pause's cause, `causeOf`).
 */
const restated = (error: ScrapeError, detail: string, mode = error.mode, keepRetryAfter = false) =>
  new ScrapeError({
    step: error.step,
    mode,
    detail,
    ...(error.url === undefined ? {} : { url: error.url }),
    ...(keepRetryAfter && error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {})
  })

/**
 * Why a pause is taken, as `runs.log` counts it: a `waf-challenge`,
 * `throttled` (temporary failures in a row, too many retries), a
 * `Retry-After` over the ceiling (`throttled` with its `retryAfter`), or a
 * request `out of attempts`. A failed session check's own pause is
 * `session check` (`paused`).
 */
const causeOf = (trouble: ScrapeError) =>
  trouble.mode === "throttled"
    ? (trouble.retryAfter === undefined ? "throttled" : "Retry-After")
    : isTemporary(trouble)
    ? "out of attempts"
    : trouble.mode

/** Temporary failures counted since the run's start or its last pause. */
const NO_FAILURES = { retries: 0, inARow: 0 }

/**
 * How every request of a run reaches `PageSource`: at most `concurrency` at
 * once, starts spaced by `rate`, each attempt within `requestTimeout`,
 * temporary failures retried up to `attempts` with a linear backoff, and a
 * `Retry-After` holding back every start. Over that, a WAF challenge or
 * throttling pauses every request, then every request not yet done starts
 * again, from memory, as long as the pause ends before the next scheduled
 * run (`config.ts` has each number, and how they compose). One per run:
 * its state (permits, turns, hold-back, failure counts, pause) is shared
 * by all of the run's requests, whatever the stage.
 */
export class RequestPolicy extends Context.Service<RequestPolicy, {
  /**
   * The page at `url`, or the failure that ended it: the last temporary one
   * after every attempt ("after 6 attempts"), any other at once, or the
   * trouble that asked for a pause when no pause can end before the next
   * scheduled run, or the session's failure after a pause.
   */
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/RequestPolicy") {
  /**
   * Reads the config once, when built, the run's start: a bad value fails
   * here, as a `ConfigError`, before any request; the next scheduled run
   * after now is the bound on pauses.
   */
  static readonly layer = Layer.effect(
    RequestPolicy,
    Effect.gen(function*() {
      const settings = yield* config.requestSettings
      const pages = yield* PageSource
      const session = yield* Session
      const limiter = yield* RateLimiter.RateLimiter
      const permits = yield* Semaphore.make(settings.concurrency)
      /** When attempts may start again after a `Retry-After`, in clock millis. */
      const holdUntil = yield* Ref.make(0)
      /** Temporary failures: since the last pause, and in a row. */
      const failures = yield* Ref.make(NO_FAILURES)
      /** The pause under way, if any: done when requests may go on, or failed. */
      const pause = yield* Ref.make<Deferred.Deferred<void, ScrapeError> | undefined>(undefined)
      /** No pause may end after this, the next scheduled run, in clock millis. */
      const nextRun = Cron.next(settings.schedule, yield* Clock.currentTimeMillis).getTime()

      /** The next turn under `rate`: one start per `1 / rate` s across the run. */
      const turn = settings.rate === "none" ? Effect.void : RateLimiter.sleep(limiter, {
        key: "requests",
        algorithm: "token-bucket",
        limit: 1,
        window: Duration.millis(1000 / settings.rate)
      }).pipe(Effect.asVoid, Effect.orDie)

      /** A pause under way stops this attempt: the request waits it out, then starts again. */
      const notPaused = (url: string) =>
        Ref.get(pause).pipe(Effect.flatMap((under) =>
          under === undefined
            ? Effect.void
            : Effect.fail(new ScrapeError({ step: "pages", mode: "paused", detail: "a pause is under way", url }))
        ))

      /** Waits out the hold-back, if any; true if it waited. */
      const heldBack = Effect.gen(function*() {
        const wait = (yield* Ref.get(holdUntil)) - (yield* Clock.currentTimeMillis)
        if (wait <= 0) return false
        yield* Effect.sleep(Duration.millis(wait))
        return true
      })

      /**
       * Ready to start: a turn, no pause, then the hold-back; a turn the
       * hold-back delayed is stale (others woke with it), so it takes a new one.
       */
      const ready = (url: string) =>
        turn.pipe(
          Effect.andThen(notPaused(url)),
          Effect.andThen(heldBack),
          Effect.repeat({ while: (held) => held }),
          Effect.asVoid
        )

      /**
       * A temporary failure is counted; the one that makes `failuresInARow`
       * in a row, or more than `retriesBeforePause` retries, is `throttled`.
       */
      const counted = (error: ScrapeError) =>
        Effect.gen(function*() {
          const { retries, inARow } = yield* Ref.updateAndGet(
            failures,
            ({ retries, inARow }) => ({ retries: retries + 1, inARow: inARow + 1 })
          )
          const why = inARow >= settings.failuresInARow
            ? `${inARow} temporary failures in a row`
            : retries > settings.retriesBeforePause
            ? `more than ${settings.retriesBeforePause} retries`
            : undefined
          return why === undefined ? error : restated(error, `${why}, the last: ${error.detail}`, "throttled")
        })

      /**
       * Any `Retry-After` holds back every start until the server's time,
       * whatever its length; a longer one than the ceiling is also
       * `throttled`. Any other temporary failure is counted.
       */
      const onFailure = (error: ScrapeError) =>
        Effect.gen(function*() {
          const { retryAfter } = error
          if (retryAfter !== undefined) {
            const now = yield* Clock.currentTimeMillis
            const until = now + Duration.toMillis(retryAfter)
            const before = yield* Ref.getAndUpdate(holdUntil, (held) => Math.max(held, until))
            // a hold-back, and the time it adds to the holds under way
            yield* Metric.update(retryAfterHolds, 1)
            yield* Metric.update(heldTime, Math.max(0, until - Math.max(before, now)))
          }
          if (retryAfter !== undefined && Duration.isGreaterThan(retryAfter, settings.retryAfterCeiling)) {
            return restated(
              error,
              `${error.detail}: asked to wait ${Duration.format(retryAfter)}, more than ${
                Duration.format(settings.retryAfterCeiling)
              }`,
              "throttled",
              true
            )
          }
          if (!isTemporary(error)) return error
          yield* Effect.logWarning(`${error.mode}: ${error.detail}${error.url === undefined ? "" : ` (${error.url})`}`)
          return yield* counted(error)
        }).pipe(Effect.flatMap(Effect.fail))

      /** One attempt; `tried` runs as it starts, once it is ready (no pause, its turn). */
      const attempt = (url: string, tried: Effect.Effect<void>) =>
        ready(url).pipe(
          Effect.andThen(tried),
          Effect.andThen(
            measured(
              url,
              pages.get(url).pipe(Effect.timeoutOrElse({
                duration: settings.requestTimeout,
                orElse: () =>
                  Effect.fail(
                    new ScrapeError({
                      step: "pages",
                      mode: "timeout",
                      detail: `no full answer in ${Duration.format(settings.requestTimeout)}`,
                      url
                    })
                  )
              }))
            )
          ),
          Effect.tap(() => Ref.update(failures, ({ retries }) => ({ retries, inARow: 0 }))),
          Effect.catch(onFailure)
        )

      /** Retry n waits n × `backoffStep`, ± `backoffJitter`. */
      const backoff = Schedule.spaced(settings.backoffStep).pipe(
        Schedule.modifyDelay(({ attempt: retry, duration }) =>
          Random.next.pipe(
            Effect.map((random) => Duration.times(duration, retry * (1 + settings.backoffJitter * (2 * random - 1))))
          )
        )
      )

      /**
       * One request's attempts: temporary failures retried alone, with the
       * backoff; `outOfAttempts` runs when the last one fails so.
       */
      const attempts = (url: string, tried: Effect.Effect<void>, outOfAttempts: Effect.Effect<void>) =>
        attempt(url, tried).pipe(
          Effect.retry({ schedule: backoff, times: settings.attempts - 1, while: isTemporary }),
          Effect.tapError((error) => isTemporary(error) ? outOfAttempts : Effect.void),
          Effect.mapError((error) =>
            isTemporary(error) ? restated(error, `${error.detail}, after ${settings.attempts} attempts`) : error
          )
        )

      /** Sleeps `ms` of a pause; the time slept, even cut short, goes to `pausedTime`. */
      const pausing = (ms: number) =>
        Clock.currentTimeMillis.pipe(Effect.flatMap((from) =>
          Effect.sleep(Duration.millis(ms)).pipe(
            Effect.ensuring(
              Clock.currentTimeMillis.pipe(Effect.flatMap((to) => Metric.update(pausedTime, to - from)))
            )
          )
        ))

      /**
       * The pause `trouble` asks for: every request waits `pauseLength`, or
       * until the hold-back if later (a `Retry-After`, even one that
       * arrives during the pause), then the session is checked; or, if it
       * would end after the next scheduled run, the run fails with
       * `trouble`. Counted by `cause` (`causeOf`), with its time, and the
       * check's outcome.
       */
      const paused = (trouble: ScrapeError, cause: string): Effect.Effect<void, ScrapeError> =>
        Effect.gen(function*() {
          const pauseEnd = (yield* Clock.currentTimeMillis) + Duration.toMillis(settings.pauseLength)
          let started = false
          while (true) {
            const now = yield* Clock.currentTimeMillis
            const end = Math.max(pauseEnd, yield* Ref.get(holdUntil))
            if (end <= now) break
            if (end > nextRun) {
              return yield* restated(
                trouble,
                `${trouble.detail}; no pause: it would end at ${
                  new Date(end).toISOString()
                }, after the next scheduled run at ${new Date(nextRun).toISOString()}`
              )
            }
            if (started) {
              yield* Effect.logWarning(`pause held back until ${new Date(end).toISOString()}: a Retry-After`)
            } else {
              started = true
              yield* increment(pauses, { cause })
              yield* Effect.logWarning(
                `pause ${Duration.format(Duration.millis(end - now))} after ${trouble.mode}: ${trouble.detail}${
                  trouble.url === undefined ? "" : ` (${trouble.url})`
                }`
              )
            }
            yield* pausing(end - now)
          }
          // a check that fails other than signed out (a challenged or unknown
          // home page, a load that timed out) is more trouble: another pause,
          // under the same bound; signed out fails the run at once
          const checked = yield* session.check.pipe(
            Effect.tap(() => increment(sessionChecks, { outcome: "ok" })),
            Effect.tapError(() => increment(sessionChecks, { outcome: "failed" })),
            Effect.as(true),
            Effect.catch((error) =>
              error.mode === "signed-out"
                ? Effect.fail(error)
                : Effect.logWarning(`session check failed: ${error.mode}: ${error.detail}`).pipe(
                  Effect.andThen(paused(error, "session check")),
                  Effect.as(false)
                )
            )
          )
          if (!checked) return yield* Effect.void
          yield* Ref.set(failures, NO_FAILURES)
          yield* Ref.set(pause, undefined)
          return yield* Effect.logInfo("pause over: the session is checked, requests go on")
        })

      /**
       * True once a pause `error` asks for is over (the request starts
       * again); false for any other failure (the request fails with it).
       * Trouble starts a pause, unless one is under way: then, like a
       * request that found a pause (`paused`), it waits that one out.
       */
      const pausedFor = (error: ScrapeError) =>
        Effect.gen(function*() {
          if (!PAUSES.has(error.mode)) return false
          if (error.mode === "paused") {
            const under = yield* Ref.get(pause)
            if (under !== undefined) yield* Deferred.await(under)
            return true
          }
          const mine = yield* Deferred.make<void, ScrapeError>()
          const under = yield* Ref.modify(pause, (current) => [current, current ?? mine])
          if (under === undefined) yield* paused(error, causeOf(error)).pipe(Deferred.into(mine))
          yield* Deferred.await(under ?? mine)
          return true
        })

      /** A request's outcome, counted once (`requests`). */
      const requestOutcome = (outcome: "first try" | "retried ok" | "out of attempts") =>
        increment(requests, { outcome })

      const get = Effect.fn("RequestPolicy.get")(function*(url: string) {
        // its attempts, across pauses, and whether it ran out of them: a
        // request out of attempts is counted so once, then never again,
        // even if it goes on after the pause and ends ok
        let tries = 0
        let ranOut = false
        const outOfAttempts = Effect.suspend(() => {
          if (ranOut) return Effect.void
          ranOut = true
          return requestOutcome("out of attempts")
        })
        const page = yield* attempts(url, Effect.sync(() => (tries += 1)), outOfAttempts).pipe(
          Effect.retry({ while: pausedFor }),
          (effect) => permits.withPermit(effect)
        )
        if (!ranOut) yield* requestOutcome(tries === 1 ? "first try" : "retried ok")
        return page
      })

      return RequestPolicy.of({ get })
    })
  ).pipe(Layer.provide(RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))))
}
