import { BunServices } from "@effect/platform-bun"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { ConfigProvider, Effect, Layer, Metric, type Result } from "effect"
import { cp, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { record, recording, replay, replaying } from "./e2e.ts"
import { PageSource } from "./page-source.ts"
import { Session } from "./session.ts"
import { type FakeGoodreads, fakeGoodreads, FIXTURE_USER, realList } from "./testing/fake-goodreads.ts"
import { bookURL, savePages } from "./testing/saved-pages.ts"

/**
 * A scrape recording, as `data/e2e/` holds one: the fake Goodreads' pages
 * for the first 50 rows of the full list (one list page) in `saved/pages/`,
 * and beside them the old app's goodreads.json on those pages, frozen.
 */
const FROZEN = join(import.meta.dir, "../fixtures/frozen-goodreads-50.json")
let dir: string
const saved = () => join(dir, "saved")
const rows = () => realList().slice(0, 50)
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-e2e-"))
  await savePages(rows(), join(saved(), "pages"))
  await cp(FROZEN, join(saved(), "goodreads.json"))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** `effect`'s result, on metrics of its own: other test files' counts are not in them. */
const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  effect.pipe(
    Effect.provide(BunServices.layer),
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.result,
    Effect.runPromise
  )

/** `replay` on the recording in `recording`, run as `bun run e2e replay` runs it. */
const replayed = (recording: string) => run(replay(recording).pipe(Effect.provide(replaying(recording))))

/** `record` into `recording` from `fake`, run as `bun run e2e record` runs it, but signed in to nothing. */
const recorded = (recordingDir: string, fake: FakeGoodreads) =>
  run(
    record(recordingDir, FIXTURE_USER).pipe(
      Effect.provide(
        recording(recordingDir, PageSource.fromFetch(fake.fetch)).pipe(
          Layer.provide(Session.none),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none" })))
        )
      )
    )
  )

/** The failure of `result`; throws if it succeeded. */
const failureOf = <A, E>(result: Result.Result<A, E>) => {
  if (result._tag !== "Failure") throw new Error("expected a failure")
  return result.failure
}

/** The files in `folder` and its subfolders, sorted. */
const filesIn = async (folder: string) => (await readdir(folder, { recursive: true })).sort()

/** `PageSource.saved(pages)`'s answer for `url`. */
const savedPage = (pages: string, url: string) =>
  run(
    Effect.gen(function*() {
      return yield* (yield* PageSource).get(url)
    }).pipe(Effect.provide(PageSource.saved(pages)))
  )

test("replay on the recording: its goodreads.json is identical to the recording's, and nothing is left behind", async () => {
  const result = await replayed(saved())
  if (result._tag !== "Success") throw new Error(String(result.failure))
  expect(result.success).toMatchObject({ books: 50, pages: 1, reviewPages: 50, bookPages: 50 })
  expect(await readdir(dir)).toEqual(["saved"])
})

test("a saved page is read by its saved name for its URL: list by page, review by id, book by its id", async () => {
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

test("a recording missing one saved page fails as not-saved at once, and writes no goodreads.json", async () => {
  const partial = join(dir, "partial")
  await cp(saved(), partial, { recursive: true })
  const row = rows()[30]!
  await rm(join(partial, "pages", `book-${row.bookId}.html`))
  const out = join(`${partial}-replay`, "goodreads.json")
  const result = await replayed(partial)
  expect(failureOf(result)).toMatchObject({
    mode: "not-saved",
    detail: expect.stringContaining(`book-${row.bookId}.html`),
    url: bookURL(row)
  })
  expect(await Bun.file(out).exists()).toBe(false)
})

test("a folder without the recording's goodreads.json is no recording: nothing is run or written", async () => {
  const pagesOnly = join(dir, "pages-only")
  await cp(join(saved(), "pages"), join(pagesOnly, "pages"), { recursive: true })
  expect(failureOf(await replayed(pagesOnly))).toMatchObject({
    step: "setup",
    mode: "no-recording",
    detail: `${pagesOnly}/goodreads.json is missing: run bun run e2e record first`
  })
  expect(await Bun.file(`${pagesOnly}-replay`).exists()).toBe(false)
})

test("a recording's goodreads.json unlike the replay's: fails as different, cmp's line says where, the replay's is kept", async () => {
  const changed = join(dir, "changed")
  await cp(saved(), changed, { recursive: true })
  const expected = join(changed, "goodreads.json")
  await Bun.write(expected, (await Bun.file(expected).text()).replace("\"id\": \"", "\"id\": \"9"))
  const output = `${changed}-replay/goodreads.json`
  expect(failureOf(await replayed(changed))).toMatchObject({
    mode: "different",
    detail: expect.stringMatching(
      new RegExp(`differ: (char|byte) \\d+, line \\d+; recording ${expected}, replay ${output}$`)
    )
  })
  expect(await Bun.file(output).text()).toBe(await Bun.file(FROZEN).text())
})

test("a failed record leaves the previous recording as it was; the next, passing, replaces it and replays identical", async () => {
  const previous = join(dir, "recorded")
  await cp(saved(), previous, { recursive: true })
  await Bun.write(join(previous, "pages", "review-999.html"), "an earlier recording's page")
  await Bun.write(join(previous, "goodreads.json"), "an earlier recording's goodreads.json")
  const before = await filesIn(previous)
  const broken = rows()[30]!
  const fake = fakeGoodreads(rows(), {
    book: (row) => (row.id === broken.id ? new Response("not found", { status: 404 }) : undefined)
  })
  expect(failureOf(await recorded(previous, fake))).toMatchObject({ url: bookURL(broken) })
  expect(await filesIn(previous)).toEqual(before)
  expect(await Bun.file(join(previous, "goodreads.json")).text()).toBe("an earlier recording's goodreads.json")
  const result = await recorded(previous, fakeGoodreads(rows()))
  if (result._tag !== "Success") throw new Error(String(result.failure))
  expect(result.success).toMatchObject({ run: { books: 50 }, rejected: [] })
  expect(await filesIn(previous)).toEqual(await filesIn(saved()))
  expect(await Bun.file(`${previous}.new`).exists()).toBe(false)
  expect((await replayed(previous))._tag).toBe("Success")
})
