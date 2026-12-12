import { expect, test } from "bun:test"
import { ConfigProvider, Cron, Duration, Effect } from "effect"
import * as config from "./config.ts"

const read = (env: Record<string, string>) =>
  Effect.runSync(config.requestSettings.parse(ConfigProvider.fromEnv({ env })))

test("with no environment variable, every setting is its default", () => {
  const settings = read({})
  expect({
    ...settings,
    requestTimeout: Duration.toMillis(settings.requestTimeout),
    backoffStep: Duration.toMillis(settings.backoffStep),
    retryAfterCeiling: Duration.toMillis(settings.retryAfterCeiling),
    pauseLength: Duration.toMillis(settings.pauseLength),
    runTimeout: Duration.toMillis(settings.runTimeout)
  }).toEqual({
    concurrency: 3,
    rate: 6,
    requestTimeout: 15_000,
    attempts: 6,
    backoffStep: 2_000,
    backoffJitter: 0.25,
    retryAfterCeiling: 60_000,
    failuresInARow: 10,
    retriesBeforePause: 100,
    pauseLength: 80_000,
    runTimeout: 55 * 60_000
  })
})

/** The cron's schedule, read alone: nothing else reads it. */
const schedule = (env: Record<string, string>) => Effect.runSync(config.schedule.parse(ConfigProvider.fromEnv({ env })))

test("the next scheduled run, by default: minute 4 of the next even hour, UTC", () => {
  const every2Hours = schedule({})
  expect(Cron.next(every2Hours, Date.UTC(2026, 11, 4, 10, 4)).toISOString()).toBe("2026-12-04T12:04:00.000Z")
  expect(Cron.next(every2Hours, Date.UTC(2026, 11, 4, 23, 30)).toISOString()).toBe("2026-12-05T00:04:00.000Z")
})

test("the environment overrides them", () => {
  const settings = read({
    SCRAPE_CONCURRENCY: "1",
    SCRAPE_RATE: "0.5",
    SCRAPE_REQUEST_TIMEOUT: "30 seconds",
    SCRAPE_ATTEMPTS: "4",
    SCRAPE_BACKOFF_STEP: "1 second",
    SCRAPE_BACKOFF_JITTER: "0",
    SCRAPE_RETRY_AFTER_CEILING: "2 minutes",
    SCRAPE_FAILURES_IN_A_ROW: "5",
    SCRAPE_RETRIES_BEFORE_PAUSE: "20",
    SCRAPE_PAUSE_LENGTH: "2 minutes",
    SCRAPE_RUN_TIMEOUT: "30 minutes"
  })
  expect(settings).toMatchObject({
    concurrency: 1,
    rate: 0.5,
    attempts: 4,
    backoffJitter: 0,
    failuresInARow: 5,
    retriesBeforePause: 20
  })
  expect(Duration.toMillis(settings.pauseLength)).toBe(120_000)
  expect(Duration.toMillis(settings.runTimeout)).toBe(30 * 60_000)
  expect(Cron.next(schedule({ SCRAPE_SCHEDULE: "4 * * * *" }), Date.UTC(2026, 11, 4, 10, 4)).toISOString()).toBe(
    "2026-12-04T11:04:00.000Z"
  )
  expect(Duration.toMillis(settings.requestTimeout)).toBe(30_000)
  expect(Duration.toMillis(settings.backoffStep)).toBe(1_000)
  expect(Duration.toMillis(settings.retryAfterCeiling)).toBe(120_000)
})

test("the retention settings default to 100 each, and the environment overrides them", () => {
  const retention = (env: Record<string, string>) =>
    Effect.runSync(config.retentionSettings.parse(ConfigProvider.fromEnv({ env })))
  expect(retention({})).toEqual({ logsKept: 100, rejectedKept: 100 })
  expect(retention({ SCRAPE_LOGS_KEPT: "5", SCRAPE_REJECTED_KEPT: "7" })).toEqual({ logsKept: 5, rejectedKept: 7 })
  expect(() => retention({ SCRAPE_LOGS_KEPT: "0" })).toThrow()
  expect(() => retention({ SCRAPE_REJECTED_KEPT: "many" })).toThrow()
})

test("the rate may be none: no cap", () => {
  expect(read({ SCRAPE_RATE: "none" }).rate).toBe("none")
})

test.each([
  ["a concurrency that is not a whole number", { SCRAPE_CONCURRENCY: "2.5" }],
  ["a concurrency of 0", { SCRAPE_CONCURRENCY: "0" }],
  ["a rate of 0", { SCRAPE_RATE: "0" }],
  ["a rate that is not a number", { SCRAPE_RATE: "fast" }],
  ["0 attempts", { SCRAPE_ATTEMPTS: "0" }],
  ["a jitter of 1 (100%)", { SCRAPE_BACKOFF_JITTER: "1" }],
  ["0 failures in a row", { SCRAPE_FAILURES_IN_A_ROW: "0" }],
  ["a run timeout that is not a duration", { SCRAPE_RUN_TIMEOUT: "an hour" }]
])("%s is a config error", (_, env) => {
  expect(() => read(env)).toThrow()
})

test("a schedule that is not a cron expression is a config error", () => {
  expect(() => schedule({ SCRAPE_SCHEDULE: "every two hours" })).toThrow()
})
