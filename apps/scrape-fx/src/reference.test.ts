import { BunServices } from "@effect/platform-bun"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, type Result } from "effect"
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PageSource } from "./page-source.ts"
import { offline, reproduce } from "./reference.ts"
import { FIXTURE_USER, realList } from "./testing/fake-goodreads.ts"
import { bookURL, savePages } from "./testing/saved-pages.ts"

/**
 * A saved run laid out as the reference run is in `data/reference/`: the
 * fake Goodreads' pages for the first 50 rows of the full list (one list
 * page) in `saved/pages/`, under the old page names, and beside them the
 * old app's goodreads.json on those pages, frozen (#101): generated twice by
 * its own code, byte-identical (cmp), with `src/testing/old-app.ts` as of
 * commit 840df4386 (deleted since), whose saved pages were byte-identical
 * (diff -r) to the ones `savePages` writes.
 */
const FROZEN = join(import.meta.dir, "../fixtures/frozen-goodreads-50.json")
let dir: string
const saved = () => join(dir, "saved")
const rows = () => realList().slice(0, 50)
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-reference-"))
  await savePages(rows(), join(saved(), "pages"))
  await cp(FROZEN, join(saved(), "goodreads.json"))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  effect.pipe(Effect.provide(BunServices.layer), Effect.result, Effect.runPromise)

/** `reproduce` on `dir`, writing `out`, run as the `reference` command runs it. */
const reproduced = (args: { dir: string; out: string }) => run(reproduce(args).pipe(Effect.provide(offline(args))))

/** The failure of `result`; throws if it succeeded. */
const failureOf = <A, E>(result: Result.Result<A, E>) => {
  if (result._tag !== "Failure") throw new Error("expected a failure")
  return result.failure
}

/** `PageSource.saved(pages)`'s answer for `url`. */
const savedPage = (pages: string, url: string) =>
  run(
    Effect.gen(function*() {
      return yield* (yield* PageSource).get(url)
    }).pipe(Effect.provide(PageSource.saved(pages)))
  )

test("offline on the saved pages, the new app writes a goodreads.json byte-identical (cmp) to the old app's, frozen", async () => {
  const out = join(dir, "new", "goodreads.json")
  const result = await reproduced({ dir: saved(), out })
  if (result._tag !== "Success") throw new Error(String(result.failure))
  expect(result.success.run).toMatchObject({ books: 50, pages: 1, reviewPages: 50, bookPages: 50 })
  expect(result.success).toMatchObject({ same: true, cmp: "" })
  // reproduce's own cmp, checked once more from outside
  expect(Bun.spawnSync(["cmp", join(saved(), "goodreads.json"), out]).exitCode).toBe(0)
})

test("a saved page is read by its old page name for its URL: list by page, review by id, book by its id", async () => {
  const pages = join(saved(), "pages")
  const [row] = rows()
  const urls = [
    `https://www.goodreads.com/review/list/${FIXTURE_USER}?shelf=%23ALL%23&per_page=100&page=1`,
    `https://www.goodreads.com/review/show/${row!.id}`,
    bookURL(row!)
  ]
  const files = ["list-p01.html", `review-${row!.id}.html`, `book-${row!.bookId}.html`]
  for (const [i, url] of urls.entries()) {
    const result = await savedPage(pages, url)
    if (result._tag !== "Success") throw new Error(String(result.failure))
    expect(result.success).toBe(await Bun.file(join(pages, files[i]!)).text())
  }
})

test("a URL with no saved page, or with no saved-page name, fails as not-saved, naming the URL", async () => {
  const pages = join(saved(), "pages")
  const missing = "https://www.goodreads.com/review/show/1"
  expect(failureOf(await savedPage(pages, missing))).toMatchObject({
    _tag: "ScrapeError",
    step: "pages",
    mode: "not-saved",
    detail: `no saved page review-1.html in ${pages}`,
    url: missing
  })
  const unnamed = "https://www.goodreads.com/user/show/1"
  expect(failureOf(await savedPage(pages, unnamed))).toMatchObject({
    mode: "not-saved",
    detail: "no saved-page name for /user/show/1",
    url: unnamed
  })
})

test("a run missing one saved page fails as not-saved at once, and writes no goodreads.json", async () => {
  const partial = join(dir, "partial")
  await cp(saved(), partial, { recursive: true })
  const row = rows()[30]!
  await rm(join(partial, "pages", `book-${row.bookId}.html`))
  const out = join(dir, "partial-out", "goodreads.json")
  const result = await reproduced({ dir: partial, out })
  expect(failureOf(result)).toMatchObject({
    mode: "not-saved",
    detail: expect.stringContaining(`book-${row.bookId}.html`),
    url: bookURL(row)
  })
  expect(await Bun.file(out).exists()).toBe(false)
})

test("a directory without the run's goodreads.json is no reference: nothing is run or written", async () => {
  const pagesOnly = join(dir, "pages-only")
  await cp(join(saved(), "pages"), join(pagesOnly, "pages"), { recursive: true })
  const out = join(dir, "pages-only-out", "goodreads.json")
  expect(failureOf(await reproduced({ dir: pagesOnly, out }))).toMatchObject({
    step: "setup",
    mode: "no-reference",
    detail: `${join(pagesOnly, "goodreads.json")} is missing`
  })
  expect(await Bun.file(out).exists()).toBe(false)
})

test("a run's goodreads.json unlike the new app's: not the same, and cmp's line says where", async () => {
  const changed = join(dir, "changed")
  await cp(saved(), changed, { recursive: true })
  const expected = join(changed, "goodreads.json")
  await Bun.write(expected, (await Bun.file(expected).text()).replace("\"id\": \"", "\"id\": \"9"))
  const result = await reproduced({ dir: changed, out: join(dir, "changed-out", "goodreads.json") })
  if (result._tag !== "Success") throw new Error(String(result.failure))
  expect(result.success.same).toBe(false)
  expect(result.success.cmp).toMatch(/differ: (char|byte) \d+, line \d+$/)
})
