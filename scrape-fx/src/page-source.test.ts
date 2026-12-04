import { expect } from "bun:test"
import { Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { PageSource } from "./page-source.ts"

const URL = "https://www.goodreads.com/review/show/1"

/**
 * A response with `status` and `headers` whose body is never sent; `cancelled`
 * becomes true when the reader cancels it.
 */
const unsentBody = (status: number, headers: Record<string, string> = {}) => {
  const body = { cancelled: false }
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: () => {
        body.cancelled = true
      }
    }),
    { status, headers }
  )
  return { body, response }
}

/** `PageSource.get(URL)` on a transport answering `response`; its failure. */
const failureOf = (response: Response) =>
  Effect.gen(function*() {
    return yield* (yield* PageSource).get(URL)
  }).pipe(Effect.provide(PageSource.fromFetch(() => Promise.resolve(response))), Effect.flip)

effectTest("a non-200's body is cancelled unread, so the connection is released", () =>
  Effect.gen(function*() {
    for (const [status, mode] of [[404, "http-error"], [503, "server-error"], [429, "too-many-requests"]] as const) {
      const { body, response } = unsentBody(status)
      const error = yield* failureOf(response)
      expect(error).toMatchObject({ step: "pages", mode, detail: `status ${status}`, url: URL })
      expect(error.retryAfter).toBeUndefined()
      expect(body.cancelled).toBe(true)
    }
  }))

effectTest("a 429's Retry-After in seconds is the wait it asks for", () =>
  Effect.gen(function*() {
    const error = yield* failureOf(unsentBody(429, { "retry-after": "10" }).response)
    expect(error).toMatchObject({ mode: "too-many-requests", detail: "status 429, Retry-After 10" })
    expect(Duration.toMillis(error.retryAfter!)).toBe(10_000)
  }))

effectTest("a 503's Retry-After as an HTTP date is the wait from now", () =>
  Effect.gen(function*() {
    yield* TestClock.setTime(Date.UTC(2026, 11, 4, 12, 0, 0))
    const error = yield* failureOf(unsentBody(503, { "retry-after": "Fri, 04 Dec 2026 12:00:30 GMT" }).response)
    expect(error.mode).toBe("server-error")
    expect(Duration.toMillis(error.retryAfter!)).toBe(30_000)
  }))

effectTest("a Retry-After on another status, or one that does not parse, is no wait", () =>
  Effect.gen(function*() {
    expect((yield* failureOf(unsentBody(500, { "retry-after": "10" }).response)).retryAfter).toBeUndefined()
    expect((yield* failureOf(unsentBody(429, { "retry-after": "soon" }).response)).retryAfter).toBeUndefined()
  }))

effectTest("a transport that fails is a network error", () =>
  Effect.gen(function*() {
    const error = yield* Effect.gen(function*() {
      return yield* (yield* PageSource).get(URL)
    }).pipe(
      Effect.provide(PageSource.fromFetch(() => Promise.reject(new TypeError("connection reset")))),
      Effect.flip
    )
    expect(error).toMatchObject({ mode: "network-error", detail: "TypeError: connection reset", url: URL })
  }))

effectTest("a 202, or a 200 that is the AWS WAF's challenge page, is a waf-challenge", () =>
  Effect.gen(function*() {
    const { body, response } = unsentBody(202)
    expect(yield* failureOf(response)).toMatchObject({ mode: "waf-challenge", detail: "status 202", url: URL })
    expect(body.cancelled).toBe(true)
    const challengePage = "<html><script>window.gokuProps = {}</script>"
      + "<script src=\"https://abc.token.awswaf.com/abc/challenge.js\"></script></html>"
    expect(yield* failureOf(new Response(challengePage))).toMatchObject({
      mode: "waf-challenge",
      detail: "status 200, the WAF's challenge page"
    })
  }))
