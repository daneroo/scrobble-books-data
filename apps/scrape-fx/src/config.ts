import { Config, Cron, Duration, Result, Schema } from "effect"

/**
 * Every number that governs a run, read through Effect `Config` (by default
 * from the environment, `ConfigProvider.fromEnv`). Each is named with the
 * loop it governs, the Effect operator it is passed to and how it composes
 * with the others; the defaults are the old app's (`old-scraper:apps/scrape/src/limits.ts`,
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
 * `backoffStep` × the retry's number, varied by `backoffJitter`.
 *
 * Over it, the run's: throttling (a `Retry-After` over `retryAfterCeiling`,
 * `failuresInARow` temporary failures in a row, more than `retriesBeforePause`
 * retries) or a WAF challenge pauses every request for `pauseLength`, or
 * until the hold-back if later; the session is checked, then every request
 * not yet done starts again with fresh attempts, the one that met the
 * trouble included. A pause is taken only if it ends before the next run of
 * `schedule`; otherwise the run fails.
 */

/**
 * Requests in flight at most (the old `--concurrency`, `-c`): 3.
 *
 * Passed to `Semaphore.make`: a request holds one permit (`withPermit`) from
 * its first turn under `rate` to its last attempt's end, its backoff waits
 * and any pause included, as the old app's workers did. So at most this many
 * requests are started and not yet done, and a stalled one holds its permit
 * for at most `attempts` × `requestTimeout` plus its waits, between pauses.
 */
export const concurrency = Config.schema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), "SCRAPE_CONCURRENCY")
  .pipe(Config.withDefault(3))

/** `concurrency`'s default, for `-c`'s in `--help` (`main.ts`), which overrides it. */
export const DEFAULT_CONCURRENCY = 3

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

/** `rate`'s default, for `--rate`'s in `--help` (`main.ts`), which overrides it. */
export const DEFAULT_RATE = 6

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
 * The longest `Retry-After` waited out without a pause: 60 s.
 *
 * Every 429 or 503 with a `Retry-After`, whatever its length, holds back
 * every attempt start (a shared `Ref`, read after each turn under `rate`)
 * until the server's time, during a pause and after it; never resume
 * early. One longer than this is also throttling: the request's failure
 * becomes `throttled`, which the per-request `Effect.retry`'s `while`
 * refuses and the pause's accepts, so every request pauses for the longer
 * of `pauseLength` and the asked wait. The hold-back itself has no number
 * of its own: its length is the server's.
 */
export const retryAfterCeiling = Config.Duration("SCRAPE_RETRY_AFTER_CEILING").pipe(
  Config.withDefault(Duration.seconds(60))
)

/**
 * This many temporary failures in a row, across all requests, is
 * throttling: 10 (the old app's `failuresInARow`).
 *
 * Counted in a shared `Ref` by every attempt that fails with a temporary
 * failure (a timeout, a network error, a 5xx, a 429), set back to 0 by any
 * page that arrives and by a pause. The failure that reaches it becomes
 * `throttled`, which the per-request `Effect.retry`'s `while` refuses and
 * the pause's `Effect.retry` `while` accepts: every request pauses. More
 * than `attempts`, so one stalled request alone cannot reach it while
 * others succeed: that request fails the run after its `attempts`.
 */
export const failuresInARow = Config.schema(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  "SCRAPE_FAILURES_IN_A_ROW"
).pipe(Config.withDefault(10))

/**
 * More retries than this since the run's start or its last pause is
 * throttling: 100 (the old app's `retriesPerPass`; a pause replaces its
 * pass, so the count starts again after each).
 *
 * Counted in the same shared `Ref` as `failuresInARow`, by every temporary
 * failure, and handled the same way: the one over it becomes `throttled`
 * and every request pauses. It catches failures spread thinly, which
 * successes keep from reaching `failuresInARow`.
 */
export const retriesBeforePause = Config.schema(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  "SCRAPE_RETRIES_BEFORE_PAUSE"
).pipe(Config.withDefault(100))

/**
 * How long every request waits after a WAF challenge or throttling: 80 s,
 * what the old app's restart took (its 60 s wait and about 20 s from a new
 * pass's start to its first book page).
 *
 * Passed to `Effect.sleep` by the request that met the trouble, inside the
 * `while` of the pause's `Effect.retry` (the outer one, around the
 * per-request retries), and longer if the `Retry-After` hold-back ends
 * later, even one set during the pause; every other request, at its next attempt start,
 * waits on the same pause (`Deferred.await`) instead of starting. After it,
 * the session is checked once, then every waiting request starts again
 * with fresh `attempts`, the one that met the trouble included, each
 * taking a turn under `rate`. Trouble met during a pause joins it; trouble
 * after it starts a new one, bounded by `schedule`, not by a count.
 */
export const pauseLength = Config.Duration("SCRAPE_PAUSE_LENGTH").pipe(
  Config.withDefault(Duration.seconds(80))
)

/**
 * When runs are scheduled, a cron expression in UTC: minute 4 of every
 * second hour, the old app's cron (the default below).
 *
 * Parsed with `Cron.parse`; `Cron.next` of the run's start, when its
 * request policy is built, is the bound on pauses: a pause is taken only
 * if it ends by then (`now + pauseLength`, or the hold-back if later, also
 * when a `Retry-After` during the pause moves it); otherwise the run fails with
 * the trouble that asked for it, leaving `goodreads.json` as it was. So a
 * run pauses as often as it can still end before the next one (about 70
 * pauses in 2 hours), never past it.
 */
export const schedule = Config.schema(
  Schema.String.check(
    Schema.makeFilter((text) => Result.isSuccess(Cron.parse(text, "UTC")) || "not a cron expression")
  ),
  "SCRAPE_SCHEDULE"
).pipe(Config.withDefault("4 */2 * * *"), Config.map((text) => Cron.parseUnsafe(text, "UTC")))

/**
 * What `bun run cron` (`cron.ts`) does when a fire time of `schedule` comes
 * while the run it started is still going: `postpone` (the default) or
 * `stop`. Either way, the fire time is logged with what was done.
 *
 * - `postpone`: the running run goes on; the fire time is skipped, as the
 *   old app's cron skips it, so the next run is at the first fire time
 *   after the running one ends.
 * - `stop`: the running run, in whichever step (monitor before, scrape,
 *   monitor diff), is interrupted (its child gets SIGTERM, and is waited
 *   for), then the fire time's run starts. A stopped run gets no diff.
 *
 * Read when the cron starts; it governs the cron's `FiberHandle`, the one
 * running run: `postpone` leaves it as it is, `stop` clears it
 * (`FiberHandle.clear`, which waits for the child to end) before
 * `FiberHandle.run`. It composes with the pause bound: a run pauses only if
 * the pause ends before the next fire time, so under either setting a run
 * that pauses fails before that time; only a run slow without pausing
 * reaches it.
 */
export const overrun = Config.Literals(["postpone", "stop"], "SCRAPE_OVERRUN").pipe(Config.withDefault("postpone"))

/**
 * Run logs kept: 100, about 8 days at a run every two hours, as the old
 * app's (`old-scraper:apps/scrape/src/logs.ts`).
 *
 * Read when a run's log is set up (`RunLog.layer`, `run-log.ts`); when the
 * run ends, its log is archived, then every file in `data/scrape-fx/logs/`
 * but the newest this many is deleted (`pruneLogs`).
 */
export const logsKept = Config.schema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), "SCRAPE_LOGS_KEPT")
  .pipe(Config.withDefault(100))

/**
 * Rejected pages kept: 100. A rejected page is a 200 that is not a usable
 * page (unknown, signed out, or a WAF challenge sent as a 200); its body
 * is written to `data/scrape-fx/rejected/`, outside `pages/`, kept across
 * runs.
 *
 * Read when a run's rejected-page store is set up (`RejectedPages.layer`,
 * `rejected-pages.ts`); after each page is written, every file in that
 * folder but the newest this many (by name, which starts with the time) is
 * deleted.
 */
export const rejectedKept = Config.schema(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  "SCRAPE_REJECTED_KEPT"
).pipe(Config.withDefault(100))

/** How much a run keeps across runs: its logs and its rejected pages. */
export const retentionSettings = Config.all({ logsKept, rejectedKept })

/** What `bun run cron` reads when it starts (`cron.ts`). */
export const cronSettings = Config.all({ schedule, overrun })

/** All of the above, read at once (`RequestPolicy.layer`). */
export const requestSettings = Config.all({
  concurrency,
  rate,
  requestTimeout,
  attempts,
  backoffStep,
  backoffJitter,
  retryAfterCeiling,
  failuresInARow,
  retriesBeforePause,
  pauseLength,
  schedule
})

export type RequestSettings = Config.Success<typeof requestSettings>
