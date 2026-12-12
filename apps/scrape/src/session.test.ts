import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { ConfigProvider, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import { ScrapeError } from "./errors.ts"
import { type Credentials, readSavedSession, Session } from "./session.ts"
import { fakeChromium, type FakeOptions, homePage } from "./testing/fake-browser.ts"

/** What one read of the saved session gives: its credentials, or the failure it names. */
type Read = Effect.Effect<Credentials, ScrapeError>

/** A reader returning each of `results` in turn, as the saved session's reader would. */
const reader = (results: Array<Read>) => {
  let reads = 0
  return { read: Effect.suspend(() => results[reads++]!), reads: () => reads }
}

const signedIn = (cookie: string): Read => Effect.succeed({ cookie, userAgent: "Chrome" })
const signedOut: Read = Effect.fail(
  new ScrapeError({ step: "login", mode: "signed-out", detail: "run bun run login", url: "https://www.goodreads.com/" })
)

effectTest(
  "the session is read when the run starts: its cookie and User-Agent go with every request",
  () =>
    Effect.gen(function*() {
      const saved = reader([signedIn("a=1")])
      const headers = yield* Effect.gen(function*() {
        return yield* (yield* Session).headers
      }).pipe(Effect.provide(Session.fromReader(saved.read)))
      expect(headers).toEqual({ Cookie: "a=1", "User-Agent": "Chrome" })
      expect(saved.reads()).toBe(1)
    })
)

effectTest(
  "signed out when the run starts, it fails as signed-out before anything else, saying to run bun run login",
  () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(Effect.void.pipe(Effect.provide(Session.fromReader(reader([signedOut]).read))))
      expect(error).toMatchObject({ step: "login", mode: "signed-out", detail: "run bun run login" })
    })
)

/** A run timeout of 4 minutes: 3 pauses of 80 s fit, not a 4th. */
const FOUR_MINUTES = ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RUN_TIMEOUT: "4 minutes" }))

const timedOut: Read = Effect.fail(
  new ScrapeError({
    step: "login",
    mode: "error",
    detail: "goto: Timeout 20000ms exceeded.",
    url: "https://www.goodreads.com/"
  })
)

effectTest(
  "a first read that fails other than signed out (the home page timed out) is read again after an 80 s pause",
  () =>
    Effect.gen(function*() {
      const saved = reader([timedOut, signedIn("a=1")])
      const fiber = yield* Effect.gen(function*() {
        return yield* (yield* Session).headers
      }).pipe(Effect.provide(Session.fromReader(saved.read)), Effect.forkChild)
      yield* TestClock.adjust("79 seconds")
      expect(saved.reads()).toBe(1)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toEqual({ Cookie: "a=1", "User-Agent": "Chrome" })
      expect(saved.reads()).toBe(2)
    })
)

effectTest(
  "a first read that keeps failing fails the run once another pause would end after the run's timeout",
  () =>
    Effect.gen(function*() {
      const saved = reader(Array.from({ length: 10 }, () => timedOut))
      const fiber = yield* Effect.void.pipe(
        Effect.provide(Session.fromReader(saved.read)),
        Effect.provide(FOUR_MINUTES),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 hour")
      expect(yield* Fiber.join(fiber)).toMatchObject({ step: "login", mode: "error" })
      expect(saved.reads()).toBe(4)
    })
)

effectTest(
  "a check reads the session again: requests after it send what it read; signed out, it fails",
  () =>
    Effect.gen(function*() {
      const saved = reader([signedIn("a=1"), signedIn("a=2"), signedOut])
      yield* Effect.gen(function*() {
        const session = yield* Session
        yield* session.check
        expect(yield* session.headers).toEqual({ Cookie: "a=2", "User-Agent": "Chrome" })
        expect(yield* Effect.flip(session.check)).toMatchObject({ mode: "signed-out" })
      }).pipe(Effect.provide(Session.fromReader(saved.read)))
      expect(saved.reads()).toBe(3)
    })
)

effectTest(
  "a session that cannot be read (the browser fails to start) is tried again, like any failure but signed out, then fails as a login error",
  () =>
    Effect.gen(function*() {
      const fiber = yield* Effect.void.pipe(
        Effect.provide(
          Session.fromReader(Effect.fail(new ScrapeError({ step: "login", mode: "error", detail: "no browser" })))
        ),
        Effect.provide(FOUR_MINUTES),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 hour")
      expect(yield* Fiber.join(fiber)).toMatchObject({ step: "login", mode: "error", detail: "no browser" })
    })
)

// The saved session file, read through the browser seam with a fake
// Chromium; the folder is a temp dir (never secrets/session/).

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-session-"))
})
afterEach(async () => {
  await chmod(dir, 0o700)
  await rm(dir, { recursive: true, force: true })
})

effectTest(
  "with no saved session file, the read fails as signed-out, saying to run bun run login in apps/scrape/, and opens no browser",
  () =>
    Effect.gen(function*() {
      const chromium = fakeChromium()
      const error = yield* Effect.flip(
        readSavedSession(dir).pipe(Effect.provide(chromium.layer), Effect.provide(BunServices.layer))
      )
      expect(error).toMatchObject({
        step: "login",
        mode: "signed-out",
        detail: `no saved session (${join(dir, "auth.json")}): run bun run login in apps/scrape/`
      })
      expect(chromium.events()).toEqual([])
    })
)

effectTest(
  "a saved session that cannot be looked at (no permission on its folder) fails the read as an error, not as missing, and opens no browser",
  () =>
    Effect.gen(function*() {
      yield* Effect.promise(() => writeFile(join(dir, "auth.json"), "{}"))
      yield* Effect.promise(() => chmod(dir, 0o000))
      const chromium = fakeChromium()
      const error = yield* Effect.flip(
        readSavedSession(dir).pipe(Effect.provide(chromium.layer), Effect.provide(BunServices.layer))
      )
      expect(error).toMatchObject({ step: "login", mode: "error" })
      expect(error.detail).toStartWith(`saved session (${join(dir, "auth.json")}): PermissionDenied`)
      expect(chromium.events()).toEqual([])
    })
)

/** A saved session file in `dir` (its content is the fake browser's business), and a fake Chromium. */
const saved = (options: FakeOptions = {}) =>
  Effect.gen(function*() {
    yield* Effect.promise(() => writeFile(join(dir, "auth.json"), "{}"))
    const chromium = fakeChromium(options)
    const read = readSavedSession(dir).pipe(Effect.provide(chromium.layer), Effect.provide(BunServices.layer))
    return { chromium, read }
  })

effectTest(
  "a saved session signed in gives the Goodreads cookies and the browser's own User-Agent, HeadlessChrome made Chrome, then closes the browser",
  () =>
    Effect.gen(function*() {
      const { chromium, read } = yield* saved({
        cookies: [{ name: "session-id", value: "1" }, { name: "at-main", value: "x" }]
      })
      expect(yield* read).toEqual({
        cookie: "session-id=1; at-main=x",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
      })
      expect(chromium.events()).toEqual([
        "launch headless",
        `context on ${
          join(dir, "auth.json")
        } as Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36`,
        "goto https://www.goodreads.com/",
        "close context",
        "close browser"
      ])
      expect(chromium.open()).toBe(0)
    })
)

effectTest(
  "a saved session signed out fails the read as signed-out, saying to run bun run login in apps/scrape/",
  () =>
    Effect.gen(function*() {
      const { chromium, read } = yield* saved({ page: () => homePage("signed-out") })
      expect(yield* Effect.flip(read)).toMatchObject({
        step: "login",
        mode: "signed-out",
        detail: "run bun run login in apps/scrape/",
        url: "https://www.goodreads.com/"
      })
      expect(chromium.open()).toBe(0)
    })
)

effectTest(
  "a run stopped while the session is read (the home page still loading) leaves the browser closed",
  () =>
    Effect.gen(function*() {
      const { chromium } = yield* saved({ goto: Effect.never })
      const fiber = yield* Effect.void.pipe(
        Effect.provide(Session.fromReader(readSavedSession(dir))),
        Effect.provide(chromium.layer),
        Effect.provide(BunServices.layer),
        Effect.forkChild
      )
      yield* chromium.loading
      expect(chromium.open()).toBe(2)
      yield* Fiber.interrupt(fiber)
      expect(chromium.open()).toBe(0)
      expect(chromium.events().slice(-2)).toEqual(["close context", "close browser"])
    })
)

/** The read, forked once its page starts loading, so the test clock moves only after that. */
const forkedRead = (options: FakeOptions) =>
  Effect.gen(function*() {
    const { chromium, read } = yield* saved(options)
    const fiber = yield* Effect.forkChild(Effect.flip(read))
    yield* chromium.loading
    return { chromium, fiber }
  })

effectTest(
  "a home page that never settles (a WAF challenge) fails the read at its 30 s deadline, naming what it showed",
  () =>
    Effect.gen(function*() {
      const { chromium, fiber } = yield* forkedRead({ page: () => homePage("waf-challenge") })
      yield* TestClock.adjust("29 seconds")
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toMatchObject({
        step: "login",
        mode: "waf-challenge",
        detail: "the home page is waf-challenge, not signed in"
      })
      expect(chromium.open()).toBe(0)
    })
)

effectTest(
  "a home page that settles signed in before its deadline (after 10 s of a WAF challenge) is read signed in",
  () =>
    Effect.gen(function*() {
      const { chromium, read } = yield* saved({
        page: (ms) => homePage(ms < 10_000 ? "waf-challenge" : "signed-in")
      })
      const fiber = yield* Effect.forkChild(read)
      yield* chromium.loading
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(fiber)).toMatchObject({ cookie: "session-id=1" })
    })
)

effectTest(
  "a home page that never loads fails the read at its 20 s deadline",
  () =>
    Effect.gen(function*() {
      const { chromium, fiber } = yield* forkedRead({ goto: Effect.never })
      yield* TestClock.adjust("19 seconds")
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toMatchObject({
        step: "login",
        mode: "error",
        detail: "goto: no answer in 20s"
      })
      expect(chromium.open()).toBe(0)
    })
)
