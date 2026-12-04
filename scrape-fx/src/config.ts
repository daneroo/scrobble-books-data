import { Config, Duration } from "effect"

/**
 * Every number that governs a run, read through Effect `Config` (by default
 * from the environment, `ConfigProvider.fromEnv`). Each is named with the
 * Effect operator it is passed to and how it composes with the others; the
 * defaults are the old app's (`apps/scrape/src/limits.ts`, the starting list).
 */

/**
 * Requests in flight at most (the old `--concurrency`, `-c`): 3.
 *
 * Passed to `Effect.forEach(…, { concurrency })` over the pages of one stage.
 * Each of those requests runs under its own `requestTimeout`, so a stalled
 * request holds one of these slots for at most that long.
 */
export const concurrency = Config.Int("SCRAPE_CONCURRENCY").pipe(Config.withDefault(3))

/**
 * One request, headers and body, must end within this: 15 s.
 *
 * Passed to `Effect.timeoutOrElse` around one `PageSource.get`: when it
 * passes, the request is interrupted, which aborts its transport signal, and
 * fails as a `ScrapeError` with mode `timeout`. It bounds one attempt, inside
 * whatever runs it under `concurrency`.
 */
export const requestTimeout = Config.Duration("SCRAPE_REQUEST_TIMEOUT").pipe(
  Config.withDefault(Duration.seconds(15))
)
