import { expect, test } from "bun:test"
import { ConfigProvider, Duration, Effect } from "effect"
import * as config from "./config.ts"

const read = (env: Record<string, string>) =>
  Effect.runSync(config.requestSettings.parse(ConfigProvider.fromEnv({ env })))

test("the defaults are the old app's", () => {
  const settings = read({})
  expect({
    ...settings,
    requestTimeout: Duration.toMillis(settings.requestTimeout),
    backoffStep: Duration.toMillis(settings.backoffStep),
    retryAfterCeiling: Duration.toMillis(settings.retryAfterCeiling)
  }).toEqual({
    concurrency: 3,
    rate: 6,
    requestTimeout: 15_000,
    attempts: 6,
    backoffStep: 2_000,
    backoffJitter: 0.25,
    retryAfterCeiling: 60_000
  })
})

test("the environment overrides them", () => {
  const settings = read({
    SCRAPE_CONCURRENCY: "1",
    SCRAPE_RATE: "0.5",
    SCRAPE_REQUEST_TIMEOUT: "30 seconds",
    SCRAPE_ATTEMPTS: "4",
    SCRAPE_BACKOFF_STEP: "1 second",
    SCRAPE_BACKOFF_JITTER: "0",
    SCRAPE_RETRY_AFTER_CEILING: "2 minutes"
  })
  expect(settings).toMatchObject({ concurrency: 1, rate: 0.5, attempts: 4, backoffJitter: 0 })
  expect(Duration.toMillis(settings.requestTimeout)).toBe(30_000)
  expect(Duration.toMillis(settings.backoffStep)).toBe(1_000)
  expect(Duration.toMillis(settings.retryAfterCeiling)).toBe(120_000)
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
  ["a jitter of 1 (100%)", { SCRAPE_BACKOFF_JITTER: "1" }]
])("%s is a config error", (_, env) => {
  expect(() => read(env)).toThrow()
})
