import { Clock, Context, Duration, Effect, Layer, Random, Ref, Schedule, Semaphore } from "effect"
import { RateLimiter } from "effect/persistence"
import * as config from "./config.ts"
import { ScrapeError } from "./errors.ts"
import { PageSource } from "./page-source.ts"

/** The failures worth another attempt: a timeout, a network error, a 5xx, a 429. */
const TEMPORARY: ReadonlySet<string> = new Set(["timeout", "network-error", "server-error", "too-many-requests"])

const isTemporary = (error: ScrapeError) => TEMPORARY.has(error.mode)

/**
 * How every request of a run reaches `PageSource`: at most `concurrency` at
 * once, starts spaced by `rate`, each attempt within `requestTimeout`,
 * temporary failures retried up to `attempts` with a linear backoff, and a
 * `Retry-After` holding back every start (`config.ts` has each number, and
 * how they compose). One per run: its state (permits, turns, hold-back) is
 * shared by all of the run's requests, whatever the stage.
 */
export class RequestPolicy extends Context.Service<RequestPolicy, {
  /**
   * The page at `url`, or the failure that ended it: the last temporary one
   * after every attempt ("after 6 attempts"), any other at once, or
   * `throttled` for a `Retry-After` over the ceiling.
   */
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/RequestPolicy") {
  /**
   * Reads the config once, when built: a bad value fails here, as a
   * `ConfigError`, before any request.
   */
  static readonly layer = Layer.effect(
    RequestPolicy,
    Effect.gen(function*() {
      const settings = yield* config.requestSettings
      const pages = yield* PageSource
      const limiter = yield* RateLimiter.RateLimiter
      const permits = yield* Semaphore.make(settings.concurrency)
      /** When attempts may start again after a `Retry-After`, in clock millis. */
      const holdUntil = yield* Ref.make(0)

      /** The next turn under `rate`: one start per `1 / rate` s across the run. */
      const turn = settings.rate === "none" ? Effect.void : RateLimiter.sleep(limiter, {
        key: "requests",
        algorithm: "token-bucket",
        limit: 1,
        window: Duration.millis(1000 / settings.rate)
      }).pipe(Effect.asVoid, Effect.orDie)

      /** Waits out the hold-back, if any; true if it waited. */
      const heldBack = Effect.gen(function*() {
        const wait = (yield* Ref.get(holdUntil)) - (yield* Clock.currentTimeMillis)
        if (wait <= 0) return false
        yield* Effect.sleep(Duration.millis(wait))
        return true
      })

      /**
       * Ready to start: a turn, then the hold-back; a turn the hold-back
       * delayed is stale (others woke with it), so it takes a new one.
       */
      const ready = turn.pipe(Effect.andThen(heldBack), Effect.repeat({ while: (held) => held }), Effect.asVoid)

      /** A `Retry-After` up to the ceiling holds back every start; a longer one is `throttled`. */
      const onFailure = (error: ScrapeError) =>
        Effect.gen(function*() {
          const { retryAfter } = error
          if (retryAfter === undefined) return error
          if (Duration.isGreaterThan(retryAfter, settings.retryAfterCeiling)) {
            return new ScrapeError({
              step: error.step,
              mode: "throttled",
              detail: `${error.detail}: asked to wait ${Duration.format(retryAfter)}, more than ${
                Duration.format(settings.retryAfterCeiling)
              }`,
              ...(error.url === undefined ? {} : { url: error.url })
            })
          }
          const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(retryAfter)
          yield* Ref.update(holdUntil, (held) => Math.max(held, until))
          return error
        }).pipe(Effect.flatMap(Effect.fail))

      const attempt = (url: string) =>
        ready.pipe(
          Effect.andThen(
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
          ),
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

      const get = Effect.fn("RequestPolicy.get")(function*(url: string) {
        return yield* attempt(url).pipe(
          Effect.retry({ schedule: backoff, times: settings.attempts - 1, while: isTemporary }),
          Effect.mapError((error) =>
            isTemporary(error)
              ? new ScrapeError({
                step: error.step,
                mode: error.mode,
                detail: `${error.detail}, after ${settings.attempts} attempts`,
                ...(error.url === undefined ? {} : { url: error.url })
              })
              : error
          ),
          (effect) => permits.withPermit(effect)
        )
      })

      return RequestPolicy.of({ get })
    })
  ).pipe(Layer.provide(RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))))
}
