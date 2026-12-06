import { BunServices } from "@effect/platform-bun"
import { expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

/** A Goodreads page tagged signed in or out, as the old app's classifier reads it. */
const tagged = (state: "signed_in" | "signed_out") => `<html><script>var x = ':${state}'</script></html>`

effectTest(
  "signed in: every request sends the session's headers and follows no redirect; only a signed-in 200 is a page",
  () =>
    Effect.gen(function*() {
      const sent: Array<RequestInit> = []
      const answers = [
        new Response(tagged("signed_in")),
        new Response(tagged("signed_out")),
        new Response("<html>no marker</html>"),
        new Response(null, { status: 302, headers: { location: "https://www.goodreads.com/user/sign_in" } })
      ]
      const layer = PageSource.fromFetch((_, init) => {
        sent.push(init)
        return Promise.resolve(answers.shift()!)
      }, { headers: Effect.succeed({ Cookie: "session=abc", "User-Agent": "Chrome" }), signedIn: true })
      const get = Effect.gen(function*() {
        return yield* (yield* PageSource).get(URL)
      }).pipe(Effect.provide(layer))
      expect(yield* get).toBe(tagged("signed_in"))
      expect(yield* Effect.flip(get)).toMatchObject({
        mode: "signed-out",
        detail: "status 200, the page is signed-out, not signed in"
      })
      expect(yield* Effect.flip(get)).toMatchObject({ mode: "layout-change" })
      expect(yield* Effect.flip(get)).toMatchObject({
        mode: "redirect-to-sign-in",
        detail: "status 302, to https://www.goodreads.com/user/sign_in"
      })
      for (const init of sent) {
        expect(init.headers).toEqual({ Cookie: "session=abc", "User-Agent": "Chrome" })
        expect(init.redirect).toBe("manual")
      }
    })
)

effectTest(
  "saving: each page is also written under the old app's name, so PageSource.saved reads it back",
  () =>
    Effect.gen(function*() {
      const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "scrape-fx-pages-")))
      const pages = join(dir, "pages")
      yield* Effect.promise(() => mkdir(pages))
      yield* Effect.promise(() => writeFile(join(pages, "review-999.html"), "an earlier run's page"))
      const book = "https://www.goodreads.com/book/show/42-a-book"
      const get = (url: string) =>
        Effect.gen(function*() {
          return yield* (yield* PageSource).get(url)
        })
      yield* Effect.all([get(URL), get(book)]).pipe(
        Effect.provide(
          PageSource.saving(pages).pipe(
            Layer.provide(PageSource.fromFetch((url) => Promise.resolve(new Response(`page at ${url}`)))),
            Layer.provide(BunServices.layer)
          )
        )
      )
      expect((yield* Effect.promise(() => readdir(pages))).sort()).toEqual(["book-42.html", "review-1.html"])
      const back = yield* Effect.all([get(URL), get(book)]).pipe(
        Effect.provide(PageSource.saved(pages).pipe(Layer.provide(BunServices.layer)))
      )
      expect(back).toEqual([`page at ${URL}`, `page at ${book}`])
      yield* Effect.promise(() => rm(dir, { recursive: true, force: true }))
    })
)
