import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import type { SessionResult } from "./saved-session.ts"
import { Session } from "./session.ts"

/** A reader returning each of `results` in turn, as `savedSession` would. */
const reader = (results: Array<SessionResult>) => {
  let reads = 0
  return { read: () => Promise.resolve(results[reads++]!), reads: () => reads }
}

const signedIn = (cookie: string): SessionResult => ({ ok: true, cookie, userAgent: "Chrome" })
const signedOut: SessionResult = {
  ok: false,
  failure: { step: "login", mode: "signed-out", detail: "run bun run login", url: "https://www.goodreads.com/" }
}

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

const timedOut: SessionResult = {
  ok: false,
  failure: {
    step: "login",
    mode: "error",
    detail: "goto: Timeout 20000ms exceeded.",
    url: "https://www.goodreads.com/"
  }
}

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
  "a first read that keeps failing fails the run once another pause would end after the next scheduled run",
  () =>
    Effect.gen(function*() {
      // the test clock starts at 00:00 UTC: the next run is at 00:04, so 3 pauses of 80 s fit, not a 4th
      const saved = reader(Array.from({ length: 10 }, () => timedOut))
      const fiber = yield* Effect.void.pipe(
        Effect.provide(Session.fromReader(saved.read)),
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
        Effect.provide(Session.fromReader(() => Promise.reject(new Error("no browser")))),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 hour")
      expect(yield* Fiber.join(fiber)).toMatchObject({ step: "login", mode: "error", detail: "no browser" })
    })
)
