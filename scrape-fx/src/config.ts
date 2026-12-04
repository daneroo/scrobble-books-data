import { Config, Duration, Schema } from "effect"

/**
 * Every number that governs a run, read through Effect `Config` (by default
 * from the environment, `ConfigProvider.fromEnv`). Each is named with the
 * loop it governs, the Effect operator it is passed to and how it composes
 * with the others; the defaults are the old app's (`apps/scrape/src/limits.ts`,
 * the starting list).
 *
 * They are read once, when a run's request policy is built
 * (`RequestPolicy.layer`, `request-policy.ts`), so a bad value fails the run
 * as a `ConfigError` before any request.
 *
 * How one request composes them, outermost first: it holds one of
 * `concurrency` permits for its whole life, waits included; each of its
 * `attempts` first takes a turn under `rate`, then waits out any `Retry-After`
 * hold-back, then runs within `requestTimeout`; between attempts it waits
 * `backoffStep` × the retry's number, varied by `backoffJitter`. A
 * `Retry-After` over `retryAfterCeiling` is not waited out: it fails the
 * request as `throttled`.
 */

/**
 * Requests in flight at most (the old `--concurrency`, `-c`): 3.
 *
 * Passed to `Semaphore.make`: a request holds one permit (`withPermit`) from
 * its first turn under `rate` to its last attempt's end, its backoff waits
 * included, as the old app's workers did. So at most this many requests are
 * started and not yet done, and a stalled one holds its permit for at most
 * `attempts` × `requestTimeout` plus its waits.
 */
export const concurrency = Config.schema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), "SCRAPE_CONCURRENCY")
  .pipe(Config.withDefault(3))

/**
 * Requests started per second at most, across all in flight (the old
 * `--rate`): 6; `none` is no cap.
 *
 * Passed to `RateLimiter.sleep` (`effect/persistence`, token bucket, limit 1
 * per `1 / rate` s): every attempt, retries included, takes the next turn,
 * so starts are spaced by `1 / rate` s whatever the `concurrency`. A turn is
 * taken inside a `concurrency` permit, so at most `concurrency` turns are
 * reserved at once; a `Retry-After` hold-back that delays a reserved turn
 * makes the attempt take a new one after it.
 */
export const rate = Config.schema(Schema.Finite.check(Schema.isGreaterThan(0)), "SCRAPE_RATE").pipe(
  Config.orElse(() => Config.Literal("none", "SCRAPE_RATE")),
  Config.withDefault(6)
)

/**
 * One attempt, headers and body, must end within this: 15 s.
 *
 * Passed to `Effect.timeoutOrElse` around one `PageSource.get`: when it
 * passes, the attempt is interrupted, which aborts its transport signal, and
 * fails as a `ScrapeError` with mode `timeout`, retried like a 5xx. It bounds
 * one attempt only, not the waits before it (`rate`, the hold-back) nor
 * between attempts (`backoffStep`).
 */
export const requestTimeout = Config.Duration("SCRAPE_REQUEST_TIMEOUT").pipe(
  Config.withDefault(Duration.seconds(15))
)

/**
 * Attempts per request, the first included: 6; then the request fails the
 * run with its last failure, named, and "after 6 attempts".
 *
 * Passed to `Effect.retry` as `times: attempts - 1`, with the backoff
 * schedule below, retrying only temporary failures: a timeout, a network
 * error, a 5xx, a 429. Any other failure ends the request at once.
 */
export const attempts = Config.schema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), "SCRAPE_ATTEMPTS")
  .pipe(Config.withDefault(6))

/**
 * The wait before retry n is n × this: 2 s, so 2, 4, 6, 8, 10 s, 30 s in all
 * (linear, as the old app).
 *
 * Passed to `Schedule.spaced`, its delay multiplied by the retry's number in
 * `Schedule.modifyDelay`; the schedule is `Effect.retry`'s. A `Retry-After`
 * longer than this wait makes the retry wait the `Retry-After` instead: the
 * hold-back is waited out after the backoff, before the attempt starts.
 */
export const backoffStep = Config.Duration("SCRAPE_BACKOFF_STEP").pipe(
  Config.withDefault(Duration.seconds(2))
)

/**
 * Each backoff wait varies by up to this fraction, either way: 0.25 (±25%).
 *
 * Applied in the same `Schedule.modifyDelay` as `backoffStep`, from Effect's
 * `Random` service (replaced in tests). It varies the backoff only, never a
 * `Retry-After`.
 */
export const backoffJitter = Config.schema(
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(1)),
  "SCRAPE_BACKOFF_JITTER"
).pipe(Config.withDefault(0.25))

/**
 * The longest `Retry-After` waited out: 60 s.
 *
 * A 429 or 503 with a `Retry-After` up to this holds back every attempt
 * start (a shared `Ref`, read after each turn under `rate`) until that time;
 * a longer one fails the request as `throttled`, not retried (`Effect.retry`'s
 * `while` refuses it). The hold-back itself has no number of its own: its
 * length is the server's.
 */
export const retryAfterCeiling = Config.Duration("SCRAPE_RETRY_AFTER_CEILING").pipe(
  Config.withDefault(Duration.seconds(60))
)

/** All of the above, read at once (`RequestPolicy.layer`). */
export const requestSettings = Config.all({
  concurrency,
  rate,
  requestTimeout,
  attempts,
  backoffStep,
  backoffJitter,
  retryAfterCeiling
})

export type RequestSettings = Config.Success<typeof requestSettings>
