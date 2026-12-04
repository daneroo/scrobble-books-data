import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { reviewPageUrl } from "./domain/review-check.ts"
import { effectTest } from "./effect-test.ts"
import { Outputs } from "./outputs.ts"
import { scrape } from "./scrape.ts"
import { FIXTURE_USER, realList } from "./testing/fake-goodreads.ts"
import { failure, fakePages, type Script, scripted } from "./testing/scripted.ts"

// Whole runs on the test clock: the fake Goodreads' pages from memory
// (`fakePages`), the real `Outputs`, so a pause of 80 s takes no time.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-test-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** The first 50 rows of the full list: one list page, 101 requests in all. */
const list = realList().slice(0, 50)

/** Where a run writes `goodreads.json`. */
const output = (name = "out") => join(dir, name, "goodreads.json")

/**
 * One run of `scrape` on `script`, with `env` as the config, writing
 * `path`, started at `start` (clock millis) and given an hour of test time;
 * its result, and the scripted Goodreads (its requests and session checks).
 */
const run = (script: Script, { path = output(), env = {}, start = 0 }: {
  path?: string
  env?: Record<string, string>
  start?: number
} = {}) =>
  Effect.gen(function*() {
    const goodreads = scripted(script, env)
    const layer = Layer.mergeAll(goodreads.layer, Outputs.layer({ path }).pipe(Layer.provide(BunServices.layer)))
    yield* TestClock.setTime(start)
    const fiber = yield* scrape(FIXTURE_USER).pipe(Effect.provide(layer), Effect.result, Effect.forkChild)
    yield* TestClock.adjust("1 hour")
    return { result: yield* Fiber.join(fiber), goodreads }
  })

const challenged = list[20]!
const CHALLENGED = reviewPageUrl(challenged.id)

effectTest(
  "a WAF challenge mid-run: every request pauses 80 s, the session is checked, the run goes on with the pages not yet done, the challenged one included, and writes the same goodreads.json",
  () =>
    Effect.gen(function*() {
      // each page takes 10 ms, so the challenge comes with review pages left
      const pages: Script = (url, attempt) =>
        Effect.sleep("10 millis").pipe(Effect.andThen(fakePages(list)(url, attempt)))
      const plain = yield* run(pages, { path: output("plain") })
      expect(plain.result._tag).toBe("Success")

      const { result, goodreads } = yield* run(
        (url, attempt) =>
          url === CHALLENGED && attempt === 1 ? failure("waf-challenge", { ms: 100 }) : pages(url, attempt)
      )
      if (result._tag !== "Success") throw new Error(String(result.failure))
      const [asked, again] = goodreads.startsOf(CHALLENGED)
      const challenge = asked! + 100
      expect(goodreads.sessionChecks()).toEqual([challenge + 80_000])
      expect(again).toBe(challenge + 80_000)
      // nothing starts during the pause; review pages were left for after it
      expect(goodreads.allStarts().filter((at) => at > challenge && at < challenge + 80_000)).toEqual([])
      const after = goodreads.urls().filter((_, i) => goodreads.allStarts()[i]! >= challenge + 80_000)
      expect(after.filter((url) => url.includes("/review/show/")).length).toBeGreaterThan(1)
      // every page asked for once, from memory, but the challenged one, twice
      const urls = goodreads.urls()
      expect(urls.filter((url) => url === CHALLENGED)).toHaveLength(2)
      expect(new Set(urls).size).toBe(urls.length - 1)
      expect([...new Set(urls)].sort()).toEqual([...new Set(plain.goodreads.urls())].sort())

      const written = yield* Effect.promise(() => Bun.file(output()).text())
      expect(written).toBe(yield* Effect.promise(() => Bun.file(output("plain")).text()))
    })
)

effectTest(
  "a run that can no longer end before the next scheduled run fails with its trouble, leaving goodreads.json as it was",
  () =>
    Effect.gen(function*() {
      const earlier = "[\"an earlier run's goodreads.json\"]\n"
      yield* Effect.promise(async () => {
        await mkdir(dirname(output()), { recursive: true })
        await Bun.write(output(), earlier)
      })
      // started at 11:58 UTC, the next run at 12:04: every review page is
      // challenged; pauses until 11:59:20, 12:00:40, 12:02:00 and 12:03:20;
      // the next would end at 12:04:40
      const pages = fakePages(list)
      const { result, goodreads } = yield* run(
        (url, attempt) => url.includes("/review/show/") ? failure("waf-challenge") : pages(url, attempt),
        { env: { SCRAPE_SCHEDULE: "4 */2 * * *" }, start: Date.UTC(2026, 11, 4, 11, 58) }
      )
      if (result._tag !== "Failure" || result.failure._tag !== "ScrapeError") {
        throw new Error("expected the run to fail with a ScrapeError")
      }
      expect(result.failure).toMatchObject({
        mode: "waf-challenge",
        detail:
          "status 202; no pause: it would end at 2026-12-04T12:04:40.000Z, after the next scheduled run at 2026-12-04T12:04:00.000Z"
      })
      expect(goodreads.sessionChecks().map((at) => new Date(at).toISOString().slice(11, 19))).toEqual([
        "11:59:20",
        "12:00:40",
        "12:02:00",
        "12:03:20"
      ])
      expect(yield* Effect.promise(() => Bun.file(output()).text())).toBe(earlier)
      expect(yield* Effect.promise(() => readdir(dirname(output())))).toEqual(["goodreads.json"])
    })
)
