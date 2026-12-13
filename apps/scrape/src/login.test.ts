import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { Effect, type Exit, Fiber, Runtime } from "effect"
import { Command } from "effect/cli"
import { TestClock, TestConsole } from "effect/testing"
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import { command, login } from "./login.ts"
import { fakeChromium, type FakeOptions, homePage } from "./testing/fake-browser.ts"

// `scraper login` on a temp session folder (never secrets/session/),
// with a fake Chromium, on the test clock.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-login-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** The exit code `scraper login` ends with for `exit`, as its runtime maps it. */
const exitCode = (exit: Exit.Exit<unknown, unknown>) => {
  let code = -1
  Runtime.defaultTeardown(exit, (c) => (code = c))
  return code
}

/** A saved session `auth.json` in `dir` (its content is the fake browser's business). */
const savedSession = (content = "{\"old\":true}") => Effect.promise(() => writeFile(join(dir, "auth.json"), content))

/** `login` on `dir` with a fake Chromium: its exit code, what it printed, the browser's events, the folder's files. */
const runLogin = (options: FakeOptions = {}, chromium = fakeChromium(options)) =>
  Effect.gen(function*() {
    const exit = yield* login(dir).pipe(
      Effect.provide(chromium.layer),
      Effect.provide(BunServices.layer),
      Effect.exit
    )
    const printed = [...(yield* TestConsole.logLines), ...(yield* TestConsole.errorLines)].map(String)
    const files = (yield* Effect.promise(() => readdir(dir))).sort()
    return { code: exitCode(exit), printed, events: chromium.events(), open: chromium.open(), files }
  }).pipe(Effect.provide(TestConsole.layer))

effectTest(
  "signed in at the first check: says signed in, nothing to do, opens no browser, exits 0",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const { code, printed, events, files } = yield* runLogin()
      expect(code).toBe(0)
      expect(printed.at(-1)).toBe("signed in, nothing to do")
      expect(events.filter((e) => e.startsWith("launch"))).toEqual(["launch headless"])
      expect(files).toEqual(["auth.json"])
    })
)

effectTest(
  "a first check challenged by the WAF: says the check couldn't tell, opens no visible browser, exits non-zero",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const chromium = fakeChromium({ page: () => homePage("waf-challenge") })
      const fiber = yield* Effect.forkChild(runLogin({}, chromium))
      yield* chromium.loading
      // the home page never settles: the check ends at its 30 s deadline
      yield* TestClock.adjust("30 seconds")
      const { code, printed, events, open, files } = yield* Fiber.join(fiber)
      expect(code).not.toBe(0)
      expect(printed.at(-1)).toBe("the check couldn't tell: the home page is waf-challenge; try again later")
      expect(events.filter((e) => e.startsWith("launch"))).toEqual(["launch headless"])
      expect(open).toBe(0)
      expect(files).toEqual(["auth.json"])
    })
)

/** The fake's pages: `auth.json` reads `before`, any file a sign-in saved reads `after`. */
const sessionPages = (before: "signed-in" | "signed-out" | "waf-challenge", after = before): FakeOptions => ({
  page: (_ms, sessionFile) => homePage(sessionFile === join(dir, "auth.json") ? before : after)
})

effectTest(
  "signed out at the first check: a visible browser opens at the Goodreads home page, preloaded with the old auth.json, until its window closes",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const { events } = yield* runLogin(sessionPages("signed-out", "signed-in"))
      const visible = events.slice(events.indexOf("launch visible"))
      expect(visible.slice(0, 4)).toEqual([
        "launch visible",
        `context on ${join(dir, "auth.json")}`,
        "goto https://www.goodreads.com/",
        "window closed"
      ])
    })
)

effectTest(
  "no saved session: a visible browser opens on no session",
  () =>
    Effect.gen(function*() {
      const { events } = yield* runLogin(sessionPages("signed-out", "signed-in"))
      expect(events[0]).toBe("launch visible")
      expect(events[1]).toBe("context on nothing")
    })
)

/** What the fake's visible browser saves: a session with a cookie whose value must never be printed. */
const SIGNED_IN_STATE = { cookies: [{ name: "at-main", value: "SECRET-COOKIE-VALUE" }], origins: [] }

const modeOf = (path: string) => Effect.promise(() => stat(path)).pipe(Effect.map((s) => s.mode & 0o777))

effectTest(
  "a sign-in that ends signed in: the dated file it saved becomes auth.json, mode 600, its folder 700; says signed in, exits 0",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      yield* Effect.promise(() => chmod(dir, 0o755))
      const { code, printed, events, open, files } = yield* runLogin({
        ...sessionPages("signed-out", "signed-in"),
        visibleState: SIGNED_IN_STATE
      })
      expect(code).toBe(0)
      expect(printed.at(-1)).toBe("signed in: saved as auth.json")
      expect(files).toEqual(["auth.json"])
      expect(JSON.parse(yield* Effect.promise(() => readFile(join(dir, "auth.json"), "utf8")))).toEqual(
        SIGNED_IN_STATE
      )
      expect(yield* modeOf(join(dir, "auth.json"))).toBe(0o600)
      expect(yield* modeOf(dir)).toBe(0o700)
      // the saved file was read headless, as a run reads it, under its dated name
      expect(events).toContain(
        `context on ${
          join(dir, "auth.1970-01-01T00-00-00.000Z-pending.json")
        } as Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36`
      )
      expect(events.filter((e) => e.startsWith("launch"))).toEqual([
        "launch headless",
        "launch visible",
        "launch headless"
      ])
      expect(open).toBe(0)
    })
)

effectTest(
  "a sign-in that ends signed out: auth.json unchanged, the dated file kept as a failed one; says signed out, exits 0",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const { code, printed, files } = yield* runLogin({ ...sessionPages("signed-out"), visibleState: SIGNED_IN_STATE })
      expect(code).toBe(0)
      expect(printed.at(-1)).toBe(
        "signed out: kept as auth.1970-01-01T00-00-00.000Z-signed-out.json; auth.json unchanged"
      )
      expect(files).toEqual(["auth.1970-01-01T00-00-00.000Z-signed-out.json", "auth.json"])
      expect(yield* Effect.promise(() => readFile(join(dir, "auth.json"), "utf8"))).toBe("{\"old\":true}")
      expect(yield* modeOf(join(dir, "auth.1970-01-01T00-00-00.000Z-signed-out.json"))).toBe(0o600)
    })
)

effectTest(
  "a sign-in whose saved file is challenged: kept as a failed -waf-challenge file, auth.json unchanged; the check couldn't tell, exits non-zero",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const chromium = fakeChromium(sessionPages("signed-out", "waf-challenge"))
      const fiber = yield* Effect.forkChild(runLogin({}, chromium))
      // the third page: the check of the saved file, after the first check and the sign-in
      yield* chromium.loads(3)
      yield* TestClock.adjust("30 seconds")
      const { code, printed, files } = yield* Fiber.join(fiber)
      expect(code).not.toBe(0)
      expect(printed.at(-1)).toBe(
        "the check couldn't tell (the home page is waf-challenge): kept as auth.1970-01-01T00-00-00.000Z-waf-challenge.json; auth.json unchanged"
      )
      expect(files).toEqual(["auth.1970-01-01T00-00-00.000Z-waf-challenge.json", "auth.json"])
    })
)

effectTest(
  "a 6th failed sign-in deletes the oldest failed file: the newest 5 are kept",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      for (let i = 0; i < 6; i++) {
        yield* runLogin(sessionPages("signed-out"))
        yield* TestClock.adjust("1 minute")
      }
      const files = (yield* Effect.promise(() => readdir(dir))).sort()
      expect(files).toEqual([
        "auth.1970-01-01T00-01-00.000Z-signed-out.json",
        "auth.1970-01-01T00-02-00.000Z-signed-out.json",
        "auth.1970-01-01T00-03-00.000Z-signed-out.json",
        "auth.1970-01-01T00-04-00.000Z-signed-out.json",
        "auth.1970-01-01T00-05-00.000Z-signed-out.json",
        "auth.json"
      ])
    })
)

effectTest(
  "the output never holds a cookie value, signed in or out, before or after a sign-in",
  () =>
    Effect.gen(function*() {
      const cookies = [{ name: "at-main", value: "SECRET-COOKIE-VALUE" }]
      const runs = [
        yield* runLogin({ ...sessionPages("signed-out", "signed-in"), cookies, visibleState: SIGNED_IN_STATE }),
        yield* runLogin({ ...sessionPages("signed-in"), cookies }),
        yield* runLogin({ ...sessionPages("signed-out"), cookies, visibleState: SIGNED_IN_STATE })
      ]
      // the sign-in saved the cookie: it is in auth.json, never printed
      expect(yield* Effect.promise(() => readFile(join(dir, "auth.json"), "utf8"))).toContain("SECRET-COOKIE-VALUE")
      for (const { printed } of runs) {
        expect(printed.length).toBeGreaterThan(0)
        for (const line of printed) expect(line).not.toContain("SECRET-COOKIE-VALUE")
      }
    })
)

effectTest(
  "a login stopped while the sign-in window is open leaves the browser closed and saves nothing",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const chromium = fakeChromium({ ...sessionPages("signed-out"), closed: Effect.never })
      const fiber = yield* Effect.forkChild(runLogin({}, chromium))
      yield* chromium.loads(2)
      expect(chromium.open()).toBe(2)
      yield* Fiber.interrupt(fiber)
      expect(chromium.open()).toBe(0)
      expect(chromium.events().slice(-2)).toEqual(["close context", "close browser"])
      expect((yield* Effect.promise(() => readdir(dir))).sort()).toEqual(["auth.json"])
    })
)

effectTest(
  "--help prints what login does and opens no browser",
  () =>
    Effect.gen(function*() {
      const chromium = fakeChromium()
      yield* Command.runWith(command(dir), { version: "0" })(["--help"]).pipe(
        Effect.provide(chromium.layer),
        Effect.provide(BunServices.layer)
      )
      const text = (yield* TestConsole.logLines).map(String).join("\n")
      expect(text).toContain("Sign in by hand and save the session")
      expect(chromium.events()).toEqual([])
    }).pipe(Effect.provide(TestConsole.layer))
)

effectTest(
  "a browser that quits before the final read (Cmd+Q, a crash): the last snapshot is saved and checked; signed in, it becomes auth.json",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const chromium = fakeChromium({
        ...sessionPages("signed-out", "signed-in"),
        visibleState: SIGNED_IN_STATE,
        closed: Effect.sleep("6 seconds"),
        quits: true
      })
      const fiber = yield* Effect.forkChild(runLogin({}, chromium))
      yield* chromium.loads(2)
      yield* TestClock.adjust("6 seconds")
      const { code, printed, files } = yield* Fiber.join(fiber)
      expect(code).toBe(0)
      expect(printed).toContain("the browser was gone before the final read: saving its last snapshot")
      expect(printed.at(-1)).toBe("signed in: saved as auth.json")
      expect(files).toEqual(["auth.json"])
      expect(JSON.parse(yield* Effect.promise(() => readFile(join(dir, "auth.json"), "utf8")))).toEqual(
        SIGNED_IN_STATE
      )
    })
)

effectTest(
  "a browser that quits before any snapshot could be read: the sign-in fails, nothing saved, auth.json unchanged, exit non-zero",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const { code, printed, files } = yield* runLogin({
        ...sessionPages("signed-out", "signed-in"),
        quits: true,
        snapshots: false
      })
      expect(code).not.toBe(0)
      expect(printed.at(-1)).toStartWith("the sign-in failed, nothing saved: storage state:")
      expect(files).toEqual(["auth.json"])
      expect(yield* Effect.promise(() => readFile(join(dir, "auth.json"), "utf8"))).toBe("{\"old\":true}")
    })
)

effectTest(
  "snapshots are taken every 5 s and after each page load while the window is open, and never written before it closes",
  () =>
    Effect.gen(function*() {
      yield* savedSession()
      const chromium = fakeChromium({
        ...sessionPages("signed-out", "signed-in"),
        visibleState: SIGNED_IN_STATE,
        closed: Effect.sleep("20 seconds")
      })
      const fiber = yield* Effect.forkChild(runLogin({}, chromium))
      yield* chromium.loads(2)
      yield* TestClock.adjust("12 seconds")
      // at once, after the page load, at 5 s and at 10 s
      expect(chromium.snapshots()).toBeGreaterThanOrEqual(4)
      expect((yield* Effect.promise(() => readdir(dir))).sort()).toEqual(["auth.json"])
      yield* TestClock.adjust("8 seconds")
      const { code, files } = yield* Fiber.join(fiber)
      expect(code).toBe(0)
      expect(files).toEqual(["auth.json"])
    })
)
