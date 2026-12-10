import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, Exit, Logger, type Scope } from "effect"
import { Command } from "effect/cli"
import { TestClock, TestConsole } from "effect/testing"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Before, BeforeFailed, command } from "./monitor.ts"

// `bun run monitor` at its entry point, on a temp data directory (the
// monitor's `data/scrape-fx/`), with a fake "before" source in place of the
// S3 fetch. Nothing here imports from the rest of scrape-fx: a test of its
// own, on the test clock.
const effectTest = <A, E>(name: string, body: () => Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>) =>
  test(name, () => Effect.runPromise(body().pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

let dataDir: string
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scrape-fx-monitor-"))
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

type Book = { id: string; title: string; [field: string]: unknown }

/** `count` books, ids `1`…, each with a short and a long field. */
const books = (count: number, from = 1): Array<Book> =>
  Array.from({ length: count }, (_, i) => ({
    id: String(from + i),
    title: `Book ${from + i}`,
    userRating: 0,
    userTags: []
  }))

const S3_FROM = "S3 2026-12-09 04:23Z"

/** A source that yields `document`, from S3 at 04:23, and counts its calls. */
const fakeSource = (document: unknown) => {
  const calls = { count: 0 }
  const source: Effect.Effect<Before, BeforeFailed> = Effect.sync(() => {
    calls.count++
    return { document: JSON.stringify(document, null, 2), from: S3_FROM }
  })
  return { source, calls }
}

/** A source that fails with `reason`. */
const failingSource = (reason: string) => Effect.fail(new BeforeFailed({ reason }))

/**
 * `bun run monitor <args>` at 2026-12-09 21:26 UTC on `dataDir` with
 * `source`: its exit, and its log lines (`LEVEL message`).
 */
const monitor = (args: ReadonlyArray<string>, source: Effect.Effect<Before, BeforeFailed> = failingSource("unused")) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(Date.parse("2026-12-09T21:26:30Z"))
    const logs: Array<string> = []
    const collect = Logger.make<unknown, void>(({ logLevel, message }) => {
      logs.push(`${logLevel} ${Array.isArray(message) ? message.join(" ") : String(message)}`)
    })
    const exit = yield* Command.runWith(command({ dataDir, source }), { version: "0" })(args).pipe(
      Effect.provide(BunServices.layer),
      Effect.provide(Logger.layer([collect])),
      Effect.exit
    )
    return { exit, logs }
  })

/** The data directory's `goodreads.json`: the scrape's output. */
const scraped = (entries: ReadonlyArray<Book>) =>
  Effect.promise(() => writeFile(join(dataDir, "goodreads.json"), JSON.stringify(entries, null, 2)))

const changesLog = () => Effect.promise(() => readFile(join(dataDir, "changes.log"), "utf8"))

/** `before` with `old` as the "before", then `diff 0` with `now` scraped: `changes.log`. */
const compared = (old: ReadonlyArray<Book>, now: ReadonlyArray<Book>) =>
  Effect.gen(function*() {
    const before = yield* monitor(["before"], fakeSource(old).source)
    expect(Exit.isSuccess(before.exit)).toBe(true)
    yield* scraped(now)
    const diff = yield* monitor(["diff", "0"])
    expect(Exit.isSuccess(diff.exit)).toBe(true)
    return { text: yield* changesLog(), logs: diff.logs }
  })

effectTest(
  "an added book: a + line with its id and title; added at the top, it moves no other book",
  () =>
    Effect.gen(function*() {
      const old = books(3)
      const { text } = yield* compared(old, [{ ...books(1, 4)[0]!, title: "A New Book" }, ...old])
      expect(text).toBe(
        [
          "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 3 books → 4 books",
          "+ 4 \"A New Book\"",
          ""
        ].join("\n")
      )
    })
)

effectTest("a removed book: a - line with its id and title", () =>
  Effect.gen(function*() {
    const old = books(3)
    const { text } = yield* compared(old, [old[0]!, old[2]!])
    expect(text).toBe(
      [
        "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 3 books → 2 books",
        "- 2 \"Book 2\"",
        ""
      ].join("\n")
    )
  }))

effectTest(
  "changed books: each changed field on its own tab-indented line, old → new; long values (a list, an object, a string over 80) only as their JSON's length; titles cut at 30",
  () =>
    Effect.gen(function*() {
      const old: Array<Book> = [
        {
          id: "9156036722",
          title: "Sweet Silver Blues (Garrett P.I., #1)",
          userRating: 0,
          userShelf: "currently-reading",
          userTags: [],
          timeline: { read: "a" },
          userReview: "",
          bookDescription: "x".repeat(80),
          averageRating: "4.0"
        },
        { id: "2", title: "Short", userRating: 3, bookDescription: "y".repeat(81) }
      ]
      const now: Array<Book> = [
        {
          id: "9156036722",
          title: "Sweet Silver Blues (Garrett P.I., #1)",
          userRating: 4,
          userShelf: "read",
          userTags: ["sf"],
          timeline: { read: "ab" },
          userReview: "Fine.",
          bookDescription: "z".repeat(80),
          averageRating: "4.0"
        },
        { id: "2", title: "Short", userRating: 3, bookDescription: "y".repeat(83) }
      ]
      const { text } = yield* compared(old, now)
      expect(text).toBe(
        [
          "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 2 books → 2 books",
          "~ 9156036722 \"Sweet Silver Blues (Garrett P.…\"",
          "\tuserRating 0 → 4",
          "\tuserShelf currently-reading → read",
          "\tuserTags 2 → 6 chars",
          "\ttimeline 12 → 13 chars",
          "\tuserReview \"\" → Fine.",
          `\tbookDescription ${"x".repeat(80)} → ${"z".repeat(80)}`,
          "~ 2 \"Short\"",
          "\tbookDescription 83 → 85 chars",
          ""
        ].join("\n")
      )
    })
)

effectTest(
  "line breaks and other control characters in titles and short values are escaped: each stays on its one line",
  () =>
    Effect.gen(function*() {
      const old: Array<Book> = [{ id: "1", title: "Two\nLines", userReview: "ok" }]
      const now: Array<Book> = [
        { id: "1", title: "Two\nLines", userReview: "fine\r\n\tthen\u0007" },
        { id: "2", title: "A\tTab", userReview: "" }
      ]
      const { text } = yield* compared(old, now)
      expect(text).toBe(
        [
          "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 1 books → 2 books",
          "~ 1 \"Two\\nLines\"",
          "\tuserReview ok → fine\\r\\n\\tthen\\u0007",
          "+ 2 \"A\\tTab\"",
          ""
        ].join("\n")
      )
    })
)

effectTest(
  "the ticket's sample block: added, changed, and one book moved, with its 1-based positions",
  () =>
    Effect.gen(function*() {
      const sweet = { id: "9156036722", title: "Sweet Silver Blues (Garrett P.I., #1)", userRating: 0 }
      const columbus = { id: "8471400772", title: "Columbus Day (Expeditionary Force, #1)", averageRating: "4.3" }
      const [a, b] = books(2)
      const old = [a!, columbus, b!, sweet]
      const now = [
        { id: "9166991238", title: "Bitter Gold Hearts (Garrett P.I., #2)", userRating: 0 },
        { ...sweet, userRating: 4 },
        a!,
        { ...columbus, averageRating: "4.2" },
        b!
      ]
      const { text } = yield* compared(old, now)
      expect(text).toBe(
        [
          "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 4 books → 5 books",
          "+ 9166991238 \"Bitter Gold Hearts (Garrett P.…\"",
          "~ 9156036722 \"Sweet Silver Blues (Garrett P.…\"",
          "\tuserRating 0 → 4",
          "~ 8471400772 \"Columbus Day (Expeditionary Fo…\"",
          "\taverageRating 4.3 → 4.2",
          "order: 1 moved",
          "\t9156036722 \"Sweet Silver Blues (Garrett P.…\" 4 → 2",
          ""
        ].join("\n")
      )
    })
)

effectTest(
  "order alone: one book moved to the top is the only one listed, not every book it shifted",
  () =>
    Effect.gen(function*() {
      const old = books(1500)
      const now = [old[1399]!, ...old.slice(0, 1399), ...old.slice(1400)]
      const { text } = yield* compared(old, now)
      expect(text).toBe(
        [
          "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 1500 books → 1500 books",
          "order: 1 moved",
          "\t1400 \"Book 1400\" 1400 → 1",
          ""
        ].join("\n")
      )
    })
)

effectTest("no changes: a one-line block", () =>
  Effect.gen(function*() {
    const { text } = yield* compared(books(3), books(3))
    expect(text).toBe("--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 3 books → 3 books  no changes\n")
  }))

effectTest("11 books added: a WARN line first, also logged as a warning; 10: none", () =>
  Effect.gen(function*() {
    const over = yield* compared(books(2), [...books(11, 100), ...books(2)])
    expect(over.text.split("\n").slice(0, 3)).toEqual([
      "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 2 books → 13 books",
      "WARN: 11 books added (more than 10)",
      "+ 100 \"Book 100\""
    ])
    expect(over.logs).toContain("Warn WARN: 11 books added (more than 10)")
    yield* Effect.promise(() => rm(join(dataDir, "changes.log")))
    const at = yield* compared(books(2), [...books(10, 100), ...books(2)])
    expect(at.text).not.toContain("WARN")
    expect(at.logs.filter((line) => line.startsWith("Warn"))).toEqual([])
  }))

effectTest("11 books removed: a WARN line first; 10: none", () =>
  Effect.gen(function*() {
    const over = yield* compared(books(13), books(2))
    expect(over.text.split("\n")[1]).toBe("WARN: 11 books removed (more than 10)")
    expect(over.logs).toContain("Warn WARN: 11 books removed (more than 10)")
    yield* Effect.promise(() => rm(join(dataDir, "changes.log")))
    const at = yield* compared(books(12), books(2))
    expect(at.text).not.toContain("WARN")
  }))

effectTest("one field changed on 51 books: a WARN line first; on 50: none", () =>
  Effect.gen(function*() {
    const rated = (entries: Array<Book>, n: number) => entries.map((b, i) => (i < n ? { ...b, userRating: 5 } : b))
    const over = yield* compared(books(60), rated(books(60), 51))
    expect(over.text.split("\n")[1]).toBe("WARN: userRating changed on 51 books (more than 50)")
    expect(over.logs).toContain("Warn WARN: userRating changed on 51 books (more than 50)")
    yield* Effect.promise(() => rm(join(dataDir, "changes.log")))
    const at = yield* compared(books(60), rated(books(60), 50))
    expect(at.text).not.toContain("WARN")
    expect(at.text.split("\n").filter((line) => line.startsWith("~"))).toHaveLength(50)
  }))

effectTest("a failed scrape: scrape failed (exit N): no new data, whatever the files", () =>
  Effect.gen(function*() {
    yield* monitor(["before"], fakeSource(books(3)).source)
    yield* scraped(books(4))
    const { exit } = yield* monitor(["diff", "2"])
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(yield* changesLog()).toBe("--- 2026-12-09 21:26Z  scrape failed (exit 2): no new data\n")
  }))

effectTest(
  "no before: the last before.json is deleted before the fetch, so a failed fetch leaves none; diff says why",
  () =>
    Effect.gen(function*() {
      yield* monitor(["before"], fakeSource(books(3)).source)
      expect(yield* Effect.promise(() => readdir(join(dataDir, "monitor")))).toContain("before.json")
      const failed = yield* monitor(["before"], failingSource("S3 fetch failed (HTTP 403)"))
      expect(Exit.isFailure(failed.exit)).toBe(true)
      expect(failed.logs).toContain("Error before: S3 fetch failed (HTTP 403)")
      expect(yield* Effect.promise(() => readdir(join(dataDir, "monitor")))).not.toContain("before.json")
      yield* scraped(books(3))
      yield* monitor(["diff", "0"])
      expect(yield* changesLog()).toBe("--- 2026-12-09 21:26Z  no before: S3 fetch failed (HTTP 403)\n")
    })
)

effectTest("no before, the before step never ended: diff says there is no before.json", () =>
  Effect.gen(function*() {
    yield* scraped(books(3))
    yield* monitor(["diff", "0"])
    expect(yield* changesLog()).toBe(
      "--- 2026-12-09 21:26Z  no before: no before.json (the before step did not end)\n"
    )
  }))

effectTest(
  "diff deletes the before it used, whatever its block: a second diff after one before says no before",
  () =>
    Effect.gen(function*() {
      const NO_BEFORE = "--- 2026-12-09 21:26Z  no before: no before.json (the before step did not end)"
      const files = () => Effect.promise(() => readdir(join(dataDir, "monitor")))
      // a diff with changes
      yield* monitor(["before"], fakeSource(books(3)).source)
      yield* scraped(books(4))
      yield* monitor(["diff", "0"])
      expect(yield* files()).toEqual([])
      yield* monitor(["diff", "0"])
      expect((yield* changesLog()).split("\n").at(-2)).toBe(NO_BEFORE)
      // a failed scrape's diff
      yield* monitor(["before"], fakeSource(books(4)).source)
      yield* monitor(["diff", "1"])
      expect(yield* files()).toEqual([])
      yield* monitor(["diff", "0"])
      expect((yield* changesLog()).split("\n").at(-2)).toBe(NO_BEFORE)
    })
)

effectTest(
  "a before that is not a list of entries with an id is not kept: no before, and why",
  () =>
    Effect.gen(function*() {
      const failed = yield* monitor(["before"], fakeSource({ books: [] }).source)
      expect(Exit.isFailure(failed.exit)).toBe(true)
      yield* scraped(books(3))
      yield* monitor(["diff", "0"])
      expect(yield* changesLog()).toBe("--- 2026-12-09 21:26Z  no before: S3 2026-12-09 04:23Z: not a list\n")
    })
)

effectTest("before keeps the document as fetched, and logs where it came from", () =>
  Effect.gen(function*() {
    const { source } = fakeSource(books(3))
    const { logs } = yield* monitor(["before"], source)
    const kept = yield* Effect.promise(() => readFile(join(dataDir, "monitor", "before.json"), "utf8"))
    expect(kept).toBe(JSON.stringify(books(3), null, 2))
    expect(logs.some((line) => line.startsWith(`Info before: ${S3_FROM}, 3 books`))).toBe(true)
  }))

effectTest("changes.log is only appended to: an earlier block stays as it was", () =>
  Effect.gen(function*() {
    yield* Effect.promise(() => writeFile(join(dataDir, "changes.log"), "--- earlier block\n"))
    yield* monitor(["diff", "1"])
    yield* monitor(["diff", "3"])
    expect(yield* changesLog()).toBe(
      [
        "--- earlier block",
        "--- 2026-12-09 21:26Z  scrape failed (exit 1): no new data",
        "--- 2026-12-09 21:26Z  scrape failed (exit 3): no new data",
        ""
      ].join("\n")
    )
  }))

effectTest("the block is logged too, line by line", () =>
  Effect.gen(function*() {
    const { logs } = yield* compared(books(2), books(3))
    expect(logs.filter((line) => line.startsWith("Info ---") || line.startsWith("Info +"))).toEqual([
      "Info --- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 2 books → 3 books",
      "Info + 3 \"Book 3\""
    ])
  }))

effectTest("--help describes before and diff, fetches nothing and writes nothing", () =>
  Effect.gen(function*() {
    const { source, calls } = fakeSource(books(1))
    for (const args of [["--help"], ["before", "--help"], ["diff", "--help"]]) {
      yield* monitor(args, source)
    }
    const text = (yield* TestConsole.logLines).map(String).join("\n")
    expect(text).toContain("before")
    expect(text).toContain("diff")
    expect(text).toContain("changes.log")
    expect(text).toContain("before.json")
    expect(calls.count).toBe(0)
    expect(yield* Effect.promise(() => readdir(dataDir))).toEqual([])
  }).pipe(Effect.provide(TestConsole.layer)))

test("nothing in the monitor's directory imports from the rest of scrape-fx", async () => {
  const files = (await readdir(import.meta.dir)).filter((name) => name.endsWith(".ts"))
  expect(files.length).toBeGreaterThan(1)
  for (const name of files) {
    const text = await readFile(join(import.meta.dir, name), "utf8")
    const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]!)
    const outside = specifiers.filter((s) => s.startsWith(".") && !s.startsWith("./"))
    expect({ name, outside }).toEqual({ name, outside: [] })
  }
})
