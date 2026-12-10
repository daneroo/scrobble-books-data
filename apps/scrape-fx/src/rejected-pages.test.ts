import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import { PageSource } from "./page-source.ts"
import { RejectedPages } from "./rejected-pages.ts"

// Rejected pages kept in a temp dir: the body of every 200 that is not a
// usable page, named by its time, its kind and its page; made-up bodies.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-rejected-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const REVIEW = "https://www.goodreads.com/review/show/1"
const BOOK = "https://www.goodreads.com/book/show/42-a-book"
const LIST = "https://www.goodreads.com/review/list/1-someone?page=3&shelf=read"

const UNKNOWN = "<html>no marker</html>"
const SIGNED_OUT = "<html><script>var x = ':signed_out'</script></html>"
const CHALLENGE = "<html><script>window.gokuProps = {}</script></html>"

/** The files in `dir`, sorted. */
const files = () => Effect.promise(async () => (await readdir(dir)).sort())

/**
 * `body` on `RejectedPages.layer(dir)` (one run), `env` as the config; its
 * result, and the log lines it wrote.
 */
const onRun = <A, E, R>(body: Effect.Effect<A, E, R>, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    const lines: Array<string> = []
    const collect = Logger.make<unknown, void>(({ message }) => {
      lines.push(Array.isArray(message) ? message.join(" ") : String(message))
    })
    const result = yield* body.pipe(
      Effect.provide(
        RejectedPages.layer(dir).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              BunServices.layer,
              ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
              Logger.layer([collect])
            )
          )
        )
      ),
      Effect.result
    )
    return { result, lines }
  })

/** `PageSource.fromFetch`, signed in, answering `answers` in turn, keeping rejected pages. */
const fetching = (answers: Array<Response>) =>
  Layer.unwrap(Effect.gen(function*() {
    const rejected = yield* RejectedPages
    return PageSource.fromFetch(() => Promise.resolve(answers.shift()!), { signedIn: true, rejected })
  }))

const get = (url: string) =>
  Effect.gen(function*() {
    return yield* (yield* PageSource).get(url)
  })

effectTest(
  "a rejected 200 of each kind (unknown, signed out, a challenge) is kept under its time, kind and page, and its path logged",
  () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(Date.UTC(2026, 11, 9, 14, 3, 5, 123))
      const { result, lines } = yield* onRun(
        Effect.gen(function*() {
          const failures = [
            yield* Effect.flip(get(REVIEW)),
            yield* Effect.flip(get(BOOK)),
            yield* Effect.flip(get(LIST))
          ]
          return failures.map((error) => error.mode)
        }).pipe(
          Effect.provide(
            fetching([new Response(UNKNOWN), new Response(SIGNED_OUT), new Response(CHALLENGE)])
          )
        )
      )
      expect(result).toMatchObject({ _tag: "Success", success: ["layout-change", "signed-out", "waf-challenge"] })
      const names = yield* files()
      expect(names).toEqual([
        "2026-12-09T14-03-05.123Z-signed-out-book-42.html",
        "2026-12-09T14-03-05.123Z-unknown-review-1.html",
        "2026-12-09T14-03-05.123Z-waf-challenge-list-p03.html"
      ])
      const read = (name: string) => Effect.promise(() => readFile(join(dir, name), "utf8"))
      expect(yield* read(names[0]!)).toBe(SIGNED_OUT)
      expect(yield* read(names[1]!)).toBe(UNKNOWN)
      expect(yield* read(names[2]!)).toBe(CHALLENGE)
      for (const name of names) {
        expect(lines).toContain(`rejected page kept: ${join(dir, name)}`)
      }
    })
)

effectTest("a usable page, and any non-200 (a 202 challenge, a 429, a 503), is not kept", () =>
  Effect.gen(function*() {
    const { result } = yield* onRun(
      Effect.gen(function*() {
        yield* get(REVIEW)
        for (const _ of [202, 429, 503]) yield* Effect.flip(get(REVIEW))
      }).pipe(
        Effect.provide(fetching([
          new Response("<html><script>var x = ':signed_in'</script></html>"),
          new Response(CHALLENGE, { status: 202 }),
          new Response(UNKNOWN, { status: 429 }),
          new Response(UNKNOWN, { status: 503 })
        ]))
      )
    )
    expect(result._tag).toBe("Success")
    expect(yield* files()).toEqual([])
  }))

/** `count` earlier rejected pages in `dir`, a day apart from 2026-01-01, the oldest first. */
const earlier = (count: number) =>
  Effect.promise(async () => {
    for (let i = 0; i < count; i++) {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().replaceAll(":", "-")
      await writeFile(join(dir, `${day}-unknown-book-${i}.html`), `page ${i}`)
    }
  })

/** One run that keeps one rejected page, at `at`. */
const keepOne = (at: number, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(at)
    return yield* onRun(
      Effect.flip(get(BOOK)).pipe(Effect.provide(fetching([new Response(UNKNOWN)]))),
      env
    )
  })

effectTest("only the last 100 rejected pages are kept by default: the oldest go first", () =>
  Effect.gen(function*() {
    yield* earlier(105)
    yield* keepOne(Date.UTC(2026, 11, 9))
    const names = yield* files()
    expect(names).toHaveLength(100)
    // 106 pages: the 6 oldest are gone, the new one is kept
    expect(names[0]).toStartWith("2026-01-07T")
    expect(names.at(-1)).toBe("2026-12-09T00-00-00.000Z-unknown-book-42.html")
  }))

effectTest("rejected pages are kept across runs, the last SCRAPE_REJECTED_KEPT of them", () =>
  Effect.gen(function*() {
    const env = { SCRAPE_REJECTED_KEPT: "3" }
    yield* earlier(1)
    yield* keepOne(Date.UTC(2026, 11, 9, 10), env)
    yield* keepOne(Date.UTC(2026, 11, 9, 12), env)
    expect(yield* files()).toEqual([
      "2026-01-01T00-00-00.000Z-unknown-book-0.html",
      "2026-12-09T10-00-00.000Z-unknown-book-42.html",
      "2026-12-09T12-00-00.000Z-unknown-book-42.html"
    ])
    // a third run: four pages, the oldest goes
    yield* keepOne(Date.UTC(2026, 11, 9, 14), env)
    expect(yield* files()).toEqual([
      "2026-12-09T10-00-00.000Z-unknown-book-42.html",
      "2026-12-09T12-00-00.000Z-unknown-book-42.html",
      "2026-12-09T14-00-00.000Z-unknown-book-42.html"
    ])
  }))
