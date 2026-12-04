import { expect } from "bun:test"
import { Effect } from "effect"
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
  "a session that cannot be read (the browser fails to start) fails as a login error",
  () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        Effect.void.pipe(Effect.provide(Session.fromReader(() => Promise.reject(new Error("no browser")))))
      )
      expect(error).toMatchObject({ step: "login", mode: "error", detail: "no browser" })
    })
)
