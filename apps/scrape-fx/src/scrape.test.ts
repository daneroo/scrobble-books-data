import { BunServices } from "@effect/platform-bun"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Layer, Logger } from "effect"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Goodreads } from "./domain/goodreads.ts"
import { Outputs } from "./outputs.ts"
import { scrape } from "./scrape.ts"
import {
  type FakeGoodreads,
  fakeGoodreads,
  FIXTURE_USER,
  realList,
  reviewPage,
  SAVED_REVIEWS
} from "./testing/fake-goodreads.ts"
import { requestsOver } from "./testing/requests.ts"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-test-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Where the new app writes `goodreads.json` in a test. */
const output = () => join(dir, "out", "goodreads.json")

/**
 * One run on `fake`, writing `path` (checked against `cueSchema`, by
 * default the repo's); its result, and the messages it logged as warnings.
 */
async function run(fake: FakeGoodreads, { path = output(), cueSchema }: { path?: string; cueSchema?: string } = {}) {
  const warnings: Array<string> = []
  const collector = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push([message].flat().join(" "))
  })
  const layer = Layer.mergeAll(
    requestsOver(fake.fetch),
    Outputs.layer({ path, ...(cueSchema === undefined ? {} : { cueSchema }) }).pipe(
      Layer.provide(BunServices.layer)
    ),
    Logger.layer([collector])
  )
  const result = await scrape(FIXTURE_USER).pipe(Effect.provide(layer), Effect.result, Effect.runPromise)
  return { result, warnings }
}

/**
 * The first 50 rows of the full list: one list page, enough for the tests
 * that need only some run, passing or failing, to take milliseconds.
 */
const smallList = () => realList().slice(0, 50)

/**
 * The old app's goodreads.json on the full list of the fake Goodreads,
 * frozen (#101): generated twice by its own code, byte-identical (cmp), with
 * `src/testing/old-app.ts` as of commit 840df4386 (deleted since).
 */
const FROZEN = join(import.meta.dir, "../fixtures/frozen-goodreads-1450.json")

/**
 * The full list's run: about 1.7 s locally, up to twice that on GitHub's
 * runner; too close to bun's default 5 s.
 */
const FULL_RUN_TIMEOUT = 30_000

/** A `goodreads.json` from an earlier run, in place before this one. */
const EARLIER = "[\"an earlier run's goodreads.json\"]\n"

async function writeEarlier() {
  await mkdir(dirname(output()), { recursive: true })
  await Bun.write(output(), EARLIER)
}

/** The run failed, `goodreads.json` is the earlier one, and nothing else was left beside it. */
async function expectLeftAsItWas(result: Awaited<ReturnType<typeof run>>["result"]) {
  if (result._tag !== "Failure") throw new Error("expected the run to fail")
  expect(await Bun.file(output()).text()).toBe(EARLIER)
  expect(await readdir(dirname(output()))).toEqual(["goodreads.json"])
  if (result.failure._tag !== "ScrapeError") throw new Error(`expected a ScrapeError: ${result.failure._tag}`)
  return result.failure
}

/** One plain run on the fake Goodreads, shared by the tests that only look at it. */
describe("a passing run on the fake Goodreads", () => {
  let shared: string
  let passing: Awaited<ReturnType<typeof run>>
  const written = () => join(shared, "out", "goodreads.json")
  beforeAll(async () => {
    shared = await mkdtemp(join(tmpdir(), "scrape-fx-test-"))
    passing = await run(fakeGoodreads(realList()), { path: written() })
  }, FULL_RUN_TIMEOUT)
  afterAll(async () => {
    await rm(shared, { recursive: true, force: true })
  })

  test(
    "on the fake Goodreads, goodreads.json is byte-identical (cmp) to the old app's, frozen, on the same fake pages",
    async () => {
      const { result } = passing
      if (result._tag !== "Success") throw new Error(String(result.failure))
      expect(result.success).toMatchObject({ books: 1450, pages: 15, reviewPages: 1450, bookPages: 1450 })
      // only goodreads.json: the staged copy CUE checked is gone
      expect(await readdir(dirname(written()))).toEqual(["goodreads.json"])
      expect(Goodreads.parse(await Bun.file(written()).json())).toHaveLength(1450)

      const cmp = Bun.spawnSync(["cmp", FROZEN, written()])
      expect(cmp.stdout.toString()).toBe("")
      expect(cmp.exitCode).toBe(0)
    }
  )

  test("a work on the list twice: a warning on a passing run, the count logged, the works returned", () => {
    const { result, warnings } = passing
    if (result._tag !== "Success") throw new Error(String(result.failure))
    expect(warnings).toEqual(["WARN: 2 works have more than one entry"])
    // in list order: Essentialism, then Shards of Honour and Shards of Honor,
    // both real rows of the saved page
    expect(result.success.warnings.repeatedWorks).toEqual([
      { workId: "25369241", ids: [SAVED_REVIEWS.essentialism, SAVED_REVIEWS.otherEssentialism] },
      { workId: "9673658", ids: ["8793576225", "8760104438"] }
    ])
    expect(result.success.warnings.shelvedDayMismatches).toEqual([])
  })
})

test("CUE checks the file before it replaces the old one: a CUE failure leaves the old file as it was", async () => {
  await writeEarlier()
  const schema = join(dir, "strict.cue")
  await Bun.write(schema, "[...{numPages: \"1\"}]\n")
  const { result, warnings } = await run(fakeGoodreads(smallList()), { cueSchema: schema })
  const failure = await expectLeftAsItWas(result)
  expect(failure).toMatchObject({ _tag: "ScrapeError", step: "outputs", mode: "cue-failure" })
  expect(failure.detail).toContain("numPages")
  // warnings are for a passing run only
  expect(warnings).toEqual([])
})

test("a failed run leaves goodreads.json as it was", async () => {
  await writeEarlier()
  const entry = smallList()[30]!
  // a 404, failing at once: a 5xx would be retried, on the real clock
  const fake = fakeGoodreads(smallList(), {
    book: (row) => row.id === entry.id ? new Response("gone", { status: 404 }) : undefined
  })
  const { result, warnings } = await run(fake)
  const failure = await expectLeftAsItWas(result)
  expect(failure).toMatchObject({
    step: "pages",
    mode: "http-error",
    url: expect.stringContaining(`/book/show/${entry.bookId}`)
  })
  expect(warnings).toEqual([])
})

test("a userAddedAt off its \"Shelved\" row's day: a warning on a passing run, the count logged, the book returned", async () => {
  const entry = smallList()[42]!
  const fake = fakeGoodreads(smallList(), {
    review: (row) =>
      row.id === entry.id
        ? new Response(reviewPage(row).replace(/\n[^\n]*\n&ndash; Shelved\n/, "\nJanuary 2, 2026\n&ndash; Shelved\n"))
        : undefined
  })
  const { result, warnings } = await run(fake)
  if (result._tag !== "Success") throw new Error(String(result.failure))
  expect(warnings).toContain("WARN: 1 book has a userAddedAt off its \"Shelved\" row's day")
  const written = Goodreads.parse(await Bun.file(output()).json())
  expect(result.success.warnings.shelvedDayMismatches).toEqual([
    {
      id: entry.id,
      userAddedAt: written.find((item) => item.id === entry.id)!.userAddedAt,
      shelvedDates: ["January 2, 2026"]
    }
  ])
})
