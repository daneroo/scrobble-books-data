import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { TestConsole } from "effect/testing"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compare, differences, entries, firstDifference, summary } from "./compare.ts"
import { effectTest } from "./effect-test.ts"

/** Real entries: the repo's example (`cue/goodreads-example.json`). */
const EXAMPLE = `${import.meta.dir}/../../cue/goodreads-example.json`

let dir: string
let text: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-compare-"))
  text = await readFile(EXAMPLE, "utf8")
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const bytes = (s: string) => new TextEncoder().encode(s)

test("firstDifference: none when identical; else the byte and line cmp would name", () => {
  expect(firstDifference(bytes("a\nb\n"), bytes("a\nb\n"))).toBeUndefined()
  expect(firstDifference(bytes("a\nb\n"), bytes("a\nc\n"))).toEqual({ byte: 3, line: 2 })
  expect(firstDifference(bytes("a\n"), bytes("a\nb"))).toEqual({ byte: 3, line: 2 })
})

test("differences: added, removed, changed fields, moved; nothing on the same entries", () => {
  const old = entries(text, "old")
  expect(old.length).toBeGreaterThan(3)
  expect(differences(old, old)).toEqual({ added: [], removed: [], changed: [], moved: 0 })

  const [first, second, third, ...rest] = old
  if (first === undefined || second === undefined || third === undefined) throw new Error("example too short")
  const changed = { ...second, userReadCount: Number(second["userReadCount"]) + 1 }
  // first removed, the second changed, the third before it, the first again as a new entry under another id
  const next = [third, changed, ...rest, { ...first, id: "1" }]
  const d = differences(old, next)
  expect(d.added.map((e) => e.id)).toEqual(["1"])
  expect(d.removed.map((e) => e.id)).toEqual([first.id])
  expect(d.changed).toEqual([{
    entry: changed,
    fields: [{ field: "userReadCount", old: second["userReadCount"], new: changed.userReadCount }]
  }])
  expect(d.moved).toBe(2)

  const lines = summary(d)
  expect(lines).toContain("added (new only): 1")
  expect(lines).toContain(`  - ${first.id} ${JSON.stringify(first["title"])}`)
  expect(lines).toContain(`      userReadCount: ${JSON.stringify(second["userReadCount"])} -> ${changed.userReadCount}`)
  expect(lines).toContain("order: 2 books in both at another place")
})

test("entries: anything but an array of entries with a string id is refused", () => {
  expect(() => entries("{}", "x")).toThrow("x: not an array")
  expect(() => entries("[{\"id\": 1}]", "x")).toThrow("x: entry 0 has no string id")
})

/** `compare` on two files in `dir`: its result, and what it logged. */
const run = (old: string, next: string) =>
  Effect.gen(function*() {
    yield* Effect.promise(() => writeFile(join(dir, "old.json"), old))
    yield* Effect.promise(() => writeFile(join(dir, "new.json"), next))
    const result = yield* compare({ old: join(dir, "old.json"), next: join(dir, "new.json") }).pipe(Effect.result)
    const lines = (yield* TestConsole.logLines).map(String)
    return { result, lines }
  }).pipe(Effect.provide(Layer.merge(TestConsole.layer, BunServices.layer)))

effectTest("compare: byte-identical files pass, said so", () =>
  Effect.gen(function*() {
    const { result, lines } = yield* run(text, text)
    expect(result._tag).toBe("Success")
    expect(lines.some((l) => l.includes("cmp: byte-identical"))).toBe(true)
  }))

effectTest(
  "compare: different files fail as not-the-same, with where cmp stops and the summary",
  () =>
    Effect.gen(function*() {
      const old = entries(text, "old")
      const { result, lines } = yield* run(text, JSON.stringify(old.slice(1), null, 2))
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") expect(result.failure.mode).toBe("not-the-same")
      expect(lines.some((l) => l.includes("cmp: differ: byte"))).toBe(true)
      expect(lines.some((l) => l.includes("removed (old only): 1"))).toBe(true)
    })
)

effectTest(
  "compare: the same entries in other bytes are said to differ only in formatting",
  () =>
    Effect.gen(function*() {
      const { result, lines } = yield* run(text, JSON.stringify(entries(text, "old")))
      expect(result._tag).toBe("Failure")
      expect(lines.some((l) => l.includes("differ only in formatting or key order"))).toBe(true)
    })
)
