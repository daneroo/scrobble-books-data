import { expect, test } from "bun:test"
import { Config, ConfigProvider, Duration, Effect } from "effect"
import * as config from "./config.ts"

const read = (env: Record<string, string>) =>
  Effect.runSync(
    Config.all({ concurrency: config.concurrency, requestTimeout: config.requestTimeout }).parse(
      ConfigProvider.fromEnv({ env })
    )
  )

test("the defaults are the old app's: 3 requests at once, 15 s per request", () => {
  const { concurrency, requestTimeout } = read({})
  expect(concurrency).toBe(3)
  expect(Duration.toMillis(requestTimeout)).toBe(15_000)
})

test("the environment overrides them", () => {
  const { concurrency, requestTimeout } = read({ SCRAPE_CONCURRENCY: "1", SCRAPE_REQUEST_TIMEOUT: "30 seconds" })
  expect(concurrency).toBe(1)
  expect(Duration.toMillis(requestTimeout)).toBe(30_000)
})

test("a concurrency that is not a whole number is a config error", () => {
  expect(() => read({ SCRAPE_CONCURRENCY: "2.5" })).toThrow()
})
