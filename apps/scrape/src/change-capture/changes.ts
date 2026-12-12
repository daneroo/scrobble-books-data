/**
 * What changed between two documents, as `changes.log`'s block says it.
 *
 * A document is plain JSON: a list of entries (objects), each keyed by its
 * `id`, its `title` shown beside it. Nothing here knows the scraper's
 * schema: fields are compared by value, and "long" is decided by the value
 * (a list, an object, or a string over 80 characters), not by the field's
 * name.
 */

/** One entry: a JSON object with an `id`. */
export type Entry = { readonly [field: string]: unknown }

/** A JSON object (not a list, not `null`). */
const isEntry = (value: unknown): value is Entry => value !== null && typeof value === "object" && !Array.isArray(value)

/** Titles are cut to this many characters, then `…`. */
const TITLE_LENGTH = 30

/** A string over this many characters is long: shown only as its length. */
const LONG_STRING = 80

/** A block warns when more than this many entries are added, or removed. */
export const MANY_ENTRIES = 10

/** A block warns when one field changes on more than this many entries. */
export const MANY_CHANGES = 50

/**
 * The entries of `text`, by id in their order; a reason when it is not a
 * list of objects, each with a unique `id` (a string or a number).
 */
export const parse = (text: string): { entries: ReadonlyArray<Entry> } | { reason: string } => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (e) {
    return { reason: `not JSON: ${e instanceof Error ? e.message : String(e)}` }
  }
  if (!Array.isArray(value)) return { reason: "not a list" }
  const seen = new Set<string>()
  const entries = value.filter(isEntry)
  for (const [i, entry] of value.entries()) {
    if (!isEntry(entry)) return { reason: `entry ${i + 1} is not an object` }
    const id = entry["id"]
    if (typeof id !== "string" && typeof id !== "number") return { reason: `entry ${i + 1} has no id` }
    if (seen.has(String(id))) return { reason: `id ${id} is there twice` }
    seen.add(String(id))
  }
  return { entries }
}

/**
 * `text` on one line: line breaks and other control characters escaped
 * (`\n`, `\r`, `\t`, else `\u0007`), so a value never breaks a line;
 * backslashes are left as they are.
 */
const oneLine = (text: string) =>
  Array.from(text, (c) => {
    const code = c.codePointAt(0)!
    if (c === "\n") return "\\n"
    if (c === "\r") return "\\r"
    if (c === "\t") return "\\t"
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
    return control ? `\\u${code.toString(16).padStart(4, "0")}` : c
  }).join("")

const idOf = (entry: Entry) => String(entry["id"])

/** `9156036722 "Sweet Silver Blues (Garrett P.…"`: the id, the title cut at 30 characters. */
const named = (entry: Entry) => {
  const value = entry["title"]
  const title = Array.from(typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value))
  return `${oneLine(idOf(entry))} "${
    oneLine(title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH).join("")}…` : title.join(""))
  }"`
}

/** Deep equality of two JSON values. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (!isEntry(a) || !isEntry(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
}

/** A list, an object, or a string over 80 characters. */
const isLong = (value: unknown) =>
  (value !== null && typeof value === "object") || (typeof value === "string" && value.length > LONG_STRING)

/**
 * A field's value as shown: a string as is (empty: `""`), its control
 * characters escaped (`oneLine`), else its JSON; absent: `(none)`.
 */
const shown = (value: unknown) =>
  value === undefined ? "(none)" : typeof value === "string" && value !== "" ? oneLine(value) : JSON.stringify(value)

/**
 * `userShelf currently-reading → read`; when either side is long, only the
 * length of each side's JSON: `timeline 286 → 401 chars`.
 */
const fieldLine = (field: string, old: unknown, now: unknown) =>
  isLong(old) || isLong(now)
    ? `\t${oneLine(field)} ${old === undefined ? "(none)" : JSON.stringify(old).length} → ${
      now === undefined ? "(none)" : JSON.stringify(now).length
    } chars`
    : `\t${oneLine(field)} ${shown(old)} → ${shown(now)}`

/** The fields that differ, in `now`'s order, then those only in `old`; never `id`. */
const changedFields = (old: Entry, now: Entry) =>
  [...new Set([...Object.keys(now), ...Object.keys(old)])].filter((field) =>
    field !== "id" && !same(old[field], now[field])
  )

/**
 * The indexes of a longest increasing subsequence of `values` (patience
 * sorting, O(n log n)).
 */
const longestIncreasing = (values: ReadonlyArray<number>) => {
  const tails: Array<number> = [] // index in `values` of the last of each length's best run
  const before: Array<number> = new Array(values.length).fill(-1)
  for (const [i, value] of values.entries()) {
    let [lo, hi] = [0, tails.length]
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (values[tails[mid]!]! < value) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) before[i] = tails[lo - 1]!
    tails[lo] = i
  }
  const kept = new Set<number>()
  for (let i = tails.at(-1) ?? -1; i !== -1; i = before[i]!) kept.add(i)
  return kept
}

/**
 * The block's lines after its header, and `warnings` (its `WARN:` lines,
 * which come first); none when nothing changed.
 *
 * - `+ <id> "<title>"` and `~ <id> "<title>"`, in `after`'s order, each
 *   changed field of a `~` on its own tab-indented line; then
 *   `- <id> "<title>"`, in `before`'s order
 * - `order: N moved`: the entries in both that are not in a longest common
 *   subsequence of the two orders, in `after`'s order, with their 1-based
 *   positions; no section when none moved
 * - `WARN:` when more than `MANY_ENTRIES` are added or removed, or one field
 *   changes on more than `MANY_CHANGES` entries
 */
export const changes = (before: ReadonlyArray<Entry>, after: ReadonlyArray<Entry>) => {
  const old = new Map(before.map((entry, i) => [idOf(entry), { entry, position: i + 1 }]))
  const now = new Set(after.map(idOf))
  const lines: Array<string> = []
  const fieldCounts = new Map<string, number>()
  let added = 0
  for (const entry of after) {
    const was = old.get(idOf(entry))
    if (was === undefined) {
      added++
      lines.push(`+ ${named(entry)}`)
      continue
    }
    const fields = changedFields(was.entry, entry)
    if (fields.length === 0) continue
    lines.push(`~ ${named(entry)}`)
    for (const field of fields) {
      fieldCounts.set(field, (fieldCounts.get(field) ?? 0) + 1)
      lines.push(fieldLine(field, was.entry[field], entry[field]))
    }
  }
  const removed = before.filter((entry) => !now.has(idOf(entry)))
  lines.push(...removed.map((entry) => `- ${named(entry)}`))

  const both = after.flatMap((entry, i) => {
    const was = old.get(idOf(entry))
    return was === undefined ? [] : [{ entry, from: was.position, to: i + 1 }]
  })
  const kept = longestIncreasing(both.map(({ from }) => from))
  const moved = both.filter((_, i) => !kept.has(i))
  if (moved.length > 0) {
    lines.push(
      `order: ${moved.length} moved`,
      ...moved.map(({ entry, from, to }) => `\t${named(entry)} ${from} → ${to}`)
    )
  }

  const warnings = [
    ...(added > MANY_ENTRIES ? [`WARN: ${added} books added (more than ${MANY_ENTRIES})`] : []),
    ...(removed.length > MANY_ENTRIES ? [`WARN: ${removed.length} books removed (more than ${MANY_ENTRIES})`] : []),
    ...[...fieldCounts]
      .filter(([, n]) => n > MANY_CHANGES)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([field, n]) => `WARN: ${field} changed on ${n} books (more than ${MANY_CHANGES})`)
  ]
  return { warnings, lines }
}
