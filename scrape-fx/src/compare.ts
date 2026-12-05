import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { ScrapeError } from "./errors.ts"

/**
 * `bun run compare <old> <new>`: two `goodreads.json`, each a file or an
 * `http(s)` URL (the old app's latest is its public S3 object), compared
 * as `cmp` does first; if they differ, what differs, book by book, so each
 * difference can be explained. Exits 0 when byte-identical, 1 otherwise.
 */

/** The public S3 object the old app uploads after every passing run (`mirror-scrape-s3.yml`). */
export const OLD_APP_LATEST = "https://im-scrobble-books.s3.amazonaws.com/goodreads.json"

/** A field's value, shown at most this long. */
const SHOWN = 80

/** Where `cmp` would stop: the first differing byte and its line (both from 1), or `undefined` if identical. */
export const firstDifference = (a: Uint8Array, b: Uint8Array): { byte: number; line: number } | undefined => {
  const n = Math.min(a.length, b.length)
  let line = 1
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return { byte: i + 1, line }
    if (a[i] === 0x0a) line++
  }
  return a.length === b.length ? undefined : { byte: n + 1, line }
}

type Entry = Readonly<Record<string, unknown>> & { readonly id: string }

/** A field that differs: its name, its old and new values. */
export interface FieldChange {
  readonly field: string
  readonly old: unknown
  readonly new: unknown
}

/** What differs between two `goodreads.json`, by entry (`id`, the review id). */
export interface Differences {
  /** In the new file only. */
  readonly added: ReadonlyArray<Entry>
  /** In the old file only. */
  readonly removed: ReadonlyArray<Entry>
  /** In both, with fields that differ (a field missing on one side is `undefined` there). */
  readonly changed: ReadonlyArray<{ readonly entry: Entry; readonly fields: ReadonlyArray<FieldChange> }>
  /** Entries in both, at another place relative to each other (the list order, last updated first). */
  readonly moved: number
}

/** The entries of a `goodreads.json`: an array of objects, each with a string `id`; throws otherwise. */
export const entries = (text: string, name: string): ReadonlyArray<Entry> => {
  const value: unknown = JSON.parse(text)
  if (!Array.isArray(value)) throw new Error(`${name}: not an array`)
  return value.map((item: unknown, i) => {
    if (!isEntry(item)) throw new Error(`${name}: entry ${i} has no string id`)
    return item
  })
}

const isEntry = (item: unknown): item is Entry =>
  typeof item === "object" && item !== null && "id" in item && typeof item.id === "string"

/** What differs, entry by entry, field by field. */
export const differences = (old: ReadonlyArray<Entry>, next: ReadonlyArray<Entry>): Differences => {
  const oldById = new Map(old.map((e) => [e.id, e]))
  const nextById = new Map(next.map((e) => [e.id, e]))
  const added = next.filter((e) => !oldById.has(e.id))
  const removed = old.filter((e) => !nextById.has(e.id))
  const changed = next.flatMap((entry) => {
    const before = oldById.get(entry.id)
    if (before === undefined) return []
    const names = [...new Set([...Object.keys(before), ...Object.keys(entry)])]
    const fields = names
      .filter((field) => !Bun.deepEquals(before[field], entry[field], true))
      .map((field) => ({ field, old: before[field], new: entry[field] }))
    return fields.length === 0 ? [] : [{ entry, fields }]
  })
  const oldOrder = old.filter((e) => nextById.has(e.id)).map((e) => e.id)
  const nextOrder = next.filter((e) => oldById.has(e.id)).map((e) => e.id)
  const moved = oldOrder.filter((id, i) => nextOrder[i] !== id).length
  return { added, removed, changed, moved }
}

/** A value as JSON, cut at `SHOWN` characters; `(none)` when missing. */
const show = (value: unknown) => {
  if (value === undefined) return "(none)"
  const text = JSON.stringify(value)
  return text.length > SHOWN ? `${text.slice(0, SHOWN - 1)}…` : text
}

const named = (e: Entry) => `${e.id} ${show(e["title"])}`

/** The differences as lines: added, removed, changed (field: old -> new), moved. */
export const summary = (d: Differences): Array<string> => {
  const lines: Array<string> = []
  lines.push(`added (new only): ${d.added.length}`)
  for (const e of d.added) lines.push(`  + ${named(e)}`)
  lines.push(`removed (old only): ${d.removed.length}`)
  for (const e of d.removed) lines.push(`  - ${named(e)}`)
  lines.push(`changed: ${d.changed.length}`)
  for (const { entry, fields } of d.changed) {
    lines.push(`  ~ ${named(entry)}`)
    for (const f of fields) lines.push(`      ${f.field}: ${show(f.old)} -> ${show(f.new)}`)
  }
  lines.push(`order: ${d.moved === 0 ? "same" : `${d.moved} books in both at another place`}`)
  if (d.added.length + d.removed.length + d.changed.length + d.moved === 0) {
    lines.push("same books, fields and order: the bytes differ only in formatting or key order")
  }
  return lines
}

/** A source's bytes, and when it was last written (a file's mtime, a URL's `Last-Modified`). */
const load = Effect.fn("load")(function*(source: string) {
  const failed = (detail: string) => new ScrapeError({ step: "setup", mode: "no-input", detail })
  if (/^https?:\/\//.test(source)) {
    return yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(source)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          written: response.headers.get("last-modified") ?? "no Last-Modified"
        }
      },
      catch: (e) => failed(`${source}: ${e instanceof Error ? e.message : String(e)}`)
    })
  }
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(source).pipe(Effect.mapError((e) => failed(e.message)))
  const info = yield* fs.stat(source).pipe(Effect.mapError((e) => failed(e.message)))
  const written = Option.match(info.mtime, { onNone: () => "no mtime", onSome: (d) => d.toISOString() })
  return { bytes, written }
})

/** Both sources loaded and compared; the summary logged; fails as `not-the-same` unless byte-identical. */
export const compare = Effect.fn("compare")(function*({ old, next }: { old: string; next: string }) {
  const a = yield* load(old)
  const b = yield* load(next)
  const decode = (bytes: Uint8Array, name: string) =>
    Effect.try({
      try: () => entries(new TextDecoder().decode(bytes), name),
      catch: (e) =>
        new ScrapeError({ step: "setup", mode: "parse-failure", detail: e instanceof Error ? e.message : String(e) })
    })
  const oldEntries = yield* decode(a.bytes, old)
  const nextEntries = yield* decode(b.bytes, next)
  yield* Effect.log(`old: ${old} (${a.written}), ${oldEntries.length} books, ${a.bytes.length} bytes`)
  yield* Effect.log(`new: ${next} (${b.written}), ${nextEntries.length} books, ${b.bytes.length} bytes`)
  const at = firstDifference(a.bytes, b.bytes)
  if (at === undefined) return yield* Effect.log("cmp: byte-identical")
  yield* Effect.log(`cmp: differ: byte ${at.byte}, line ${at.line}`)
  for (const line of summary(differences(oldEntries, nextEntries))) yield* Effect.log(line)
  return yield* new ScrapeError({ step: "outputs", mode: "not-the-same", detail: `${old} and ${next} differ` })
})

const command = Command.make(
  "compare",
  {
    old: Argument.String("old").pipe(
      Argument.withDescription(`the old app's goodreads.json: a file, or a URL (its latest: ${OLD_APP_LATEST})`)
    ),
    next: Argument.String("new").pipe(
      Argument.withDescription("the new app's goodreads.json: a file, or a URL")
    )
  },
  compare
).pipe(
  Command.withDescription(
    "cmp two goodreads.json; if they differ, the books added, removed and changed (each field: old -> new), and how many moved. Exits 0 when byte-identical, 1 otherwise."
  )
)

if (import.meta.main) {
  command.pipe(Command.run({ version: "0.0.0" }), Effect.provide(BunServices.layer), BunRuntime.runMain)
}
