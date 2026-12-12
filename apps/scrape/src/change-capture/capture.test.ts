import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, Logger, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Before, BeforeFailed, captureChanges } from "./capture.ts"

// Change capture around a work that returns `now`, on a temp `changes.log`,
// with a fake "before" source in place of the S3 fetch. Nothing here
// imports from the rest of the app: a test of its own, on the test clock.
// How each kind of run's block reads (passed, failed, stopped, no before)
// is tested on the run itself (`main.test.ts`).
const effectTest = <A, E>(name: string, body: () => Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>) =>
  test(name, () => Effect.runPromise(body().pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

let dataDir: string
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scrape-changes-"))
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

/** A source that yields `document`, from S3 at 04:23. */
const fakeSource = (document: unknown): Effect.Effect<Before, BeforeFailed> =>
  Effect.sync(() => ({ document: JSON.stringify(document, null, 2), from: S3_FROM }))

const changesLog = () => Effect.promise(() => readFile(join(dataDir, "changes.log"), "utf8"))

/**
 * A run at 2026-12-09 21:26 UTC whose work returns `now`, `before` its
 * "before" source: `changes.log`, and the log lines (`LEVEL message`).
 */
const captured = (before: Effect.Effect<Before, BeforeFailed>, now: ReadonlyArray<Book>) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(Date.parse("2026-12-09T21:26:30Z"))
    const logs: Array<string> = []
    const collect = Logger.make<unknown, void>(({ logLevel, message }) => {
      logs.push(`${logLevel} ${Array.isArray(message) ? message.join(" ") : String(message)}`)
    })
    yield* Effect.succeed(now).pipe(
      captureChanges({ log: join(dataDir, "changes.log"), before }),
      Effect.provide(BunServices.layer),
      Effect.provide(Logger.layer([collect]))
    )
    return { text: yield* changesLog(), logs }
  })

/** A run whose "before" is `old` and whose work returns `now`. */
const compared = (old: ReadonlyArray<Book>, now: ReadonlyArray<Book>) => captured(fakeSource(old), now)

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
  "a sample block: added, changed, and one book moved, with its 1-based positions",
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

effectTest(
  "a before that is not a list of entries with an id is not used: no before, and why, also logged",
  () =>
    Effect.gen(function*() {
      const { text, logs } = yield* captured(fakeSource({ books: [] }), books(3))
      expect(text).toBe("--- 2026-12-09 21:26Z  no before: S3 2026-12-09 04:23Z: not a list\n")
      expect(logs).toContain("Warn before: none: S3 2026-12-09 04:23Z: not a list")
    })
)

effectTest("a failed source: no before, and why", () =>
  Effect.gen(function*() {
    const { text } = yield* captured(Effect.fail(new BeforeFailed({ reason: "S3 fetch failed (HTTP 403)" })), books(3))
    expect(text).toBe("--- 2026-12-09 21:26Z  no before: S3 fetch failed (HTTP 403)\n")
  }))

effectTest("changes.log is only appended to: an earlier block stays as it was", () =>
  Effect.gen(function*() {
    yield* Effect.promise(() => writeFile(join(dataDir, "changes.log"), "--- earlier block\n"))
    yield* compared(books(3), books(3))
    yield* compared(books(3), books(2))
    expect(yield* changesLog()).toBe(
      [
        "--- earlier block",
        "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 3 books → 3 books  no changes",
        "--- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 3 books → 2 books",
        "- 3 \"Book 3\"",
        ""
      ].join("\n")
    )
  }))

effectTest("the block is logged too, line by line", () =>
  Effect.gen(function*() {
    const { logs } = yield* compared(books(2), books(3))
    expect(logs.filter((line) => line.startsWith("Info "))).toEqual([
      `Info before: ${S3_FROM}, 2 books`,
      "Info --- 2026-12-09 21:26Z  before: S3 2026-12-09 04:23Z, 2 books → 3 books",
      "Info + 3 \"Book 3\""
    ])
  }))

test("nothing in change capture's directory imports from the rest of the app", async () => {
  const files = (await readdir(import.meta.dir)).filter((name) => name.endsWith(".ts"))
  expect(files.length).toBeGreaterThan(1)
  for (const name of files) {
    const text = await readFile(join(import.meta.dir, name), "utf8")
    const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]!)
    const outside = specifiers.filter((s) => s.startsWith(".") && !s.startsWith("./"))
    expect({ name, outside }).toEqual({ name, outside: [] })
  }
})
