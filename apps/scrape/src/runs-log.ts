import { Cause, Effect, Exit, FileSystem, Metric, Path } from "effect"
import {
  attemptOutcomes,
  attemptTime,
  booksWritten,
  countOf,
  failures,
  heldTime,
  type MetricCount,
  metricCounts,
  pausedTime,
  pauses,
  publishes,
  rejectedKept,
  requests,
  retryAfterHolds,
  runEnds,
  sessionChecks,
  sessionReads
} from "./monitoring.ts"

/**
 * `runs.log`: one block per run, appended, never pruned, read with `tail`.
 * Its only caller is the run log layer (`run-log.ts`), at its two points:
 * a run's end (`ended`), and a run's start when the last run left its
 * live log behind (`didNotEnd`). Each builds the block's lines; the
 * layer appends them (`append`) and logs them, even when the append fails,
 * so stdout, the run's log and `runs.log` say the same; each line in
 * `runs.log` is first passed through the layer's `redact`, as the loggers.
 *
 * ```text
 * --- 2026-12-10 03:04Z → 03:26Z  PASS 22m 24s  1464 books  published
 * attempts  2965: ok 2943 · timeout 20 · waf-challenge 2
 * requests  2943: first try 2921 · retried ok 22 · out of attempts 0
 * pauses    2 (waf-challenge 2) · paused 2m 46s · Retry-After holds 0
 * session   read first try · checks 2 ok, 0 failed
 * latency      p50      p95      max
 *   list     4.502s   6.066s   6.066s
 *   review   0.609s   1.014s  15.009s
 *   book     1.333s   1.778s   8.464s
 * memory    rss 312 MB · heap 48 MB
 * ```
 *
 * Times in UTC; every count from the run's metrics (`monitoring.ts`). The
 * header's publish is `published`, `not published` or `upload failed:
 * <reason>`; a failed run adds `failure <message>` and, when the page
 * that failed it was kept as a rejected page (same page, same failure
 * mode), `rejected <file>`. The last line is the memory the process holds
 * when the run ends (`memory`, in MB). Every line is one line: a value's line breaks
 * and other control characters are escaped (`\n`). A line with no
 * data is left out (no attempts: no `attempts`, `requests`, `pauses` or
 * `latency`, but `session` still, as a run that failed at the session read;
 * a session never read nor checked: no `session`).
 */

/** How a run ended, as its block's header says it. */
type Outcome = "PASS" | "FAIL" | "STOPPED" | "DID NOT END"

/** `2026-12-10 03:04Z`. */
const minute = (millis: number) => new Date(millis).toISOString().slice(0, 16).replace("T", " ") + "Z"

/** `03:26Z` on the same day as `start`, else with its date. */
const endMinute = (start: number | undefined, end: number) =>
  start !== undefined && minute(start).slice(0, 10) === minute(end).slice(0, 10) ? minute(end).slice(11) : minute(end)

/** `22m 24s`, `1h 2m 0s`, `4s`: whole seconds. */
const took = (millis: number) => {
  const total = Math.max(0, Math.floor(millis / 1000))
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
  return h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`
}

/** `--- <start> → <end>  <outcome> <took>[  <rest>…]`; an unknown start is `?`. */
const header = (start: number | undefined, end: number, outcome: Outcome, rest: ReadonlyArray<string>) =>
  [
    `--- ${start === undefined ? "?" : minute(start)} → ${endMinute(start, end)}`,
    start === undefined ? outcome : `${outcome} ${took(end - start)}`,
    ...rest
  ].join("  ")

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

/** A line's label, padded so the values line up: `attempts  `. */
const label = (name: string) => name.padEnd(10)

/** `4.502s`: milliseconds as seconds, three decimals. */
const seconds = (millis: number | undefined) => millis === undefined ? "-" : `${(millis / 1000).toFixed(3)}s`

/** `n (a 2, b 1)`: the counts by `attribute`, most first, then by name; just `n` if none. */
const byAttribute = (counts: ReadonlyArray<MetricCount>, attribute: string) => {
  const totals = new Map<string, number>()
  for (const { attributes, count } of counts) {
    const value = attributes[attribute]
    if (value !== undefined && count > 0) totals.set(value, (totals.get(value) ?? 0) + count)
  }
  const total = [...totals.values()].reduce((sum, n) => sum + n, 0)
  const listed = [...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  return total === 0 ? "0" : `${total} (${listed.map(([value, n]) => `${value} ${n}`).join(", ")})`
}

/**
 * `pauses    2 (waf-challenge 2) · paused 2m 46s · Retry-After holds 1 · held 30s`:
 * no time paused when no pause, no time held when no hold.
 */
const pausesLine = Effect.gen(function*() {
  const taken = byAttribute(yield* metricCounts(pauses), "cause")
  const holds = (yield* Metric.value(retryAfterHolds)).count
  return [
    `${label("pauses")}${taken}`,
    ...(taken === "0" ? [] : [`paused ${took((yield* Metric.value(pausedTime)).count)}`]),
    `Retry-After holds ${holds}`,
    ...(holds === 0 ? [] : [`held ${took((yield* Metric.value(heldTime)).count)}`])
  ].join(" · ")
})

/**
 * `session   read first try · checks 2 ok, 0 failed`: the read at the
 * start (`read first try`, `read after 2 retries`, `not read (1 failed)`),
 * then the checks after pauses; none if the session was never read nor
 * checked (a run on a session that needs none).
 */
const sessionLines = Effect.gen(function*() {
  const reads = yield* metricCounts(sessionReads)
  const [read, unread] = [countOf(reads, "outcome", "ok"), countOf(reads, "outcome", "failed")]
  const checks = yield* metricCounts(sessionChecks)
  const [ok, failed] = [countOf(checks, "outcome", "ok"), countOf(checks, "outcome", "failed")]
  if (read + unread + ok + failed === 0) return []
  const first = read + unread === 0
    ? []
    : read === 0
    ? [`not read (${unread} failed)`]
    : [unread === 0 ? "read first try" : `read after ${unread} ${unread === 1 ? "retry" : "retries"}`]
  return [`${label("session")}${[...first, `checks ${ok} ok, ${failed} failed`].join(" · ")}`]
})

/**
 * The lines from the run's metrics: attempts by outcome (`ok` first, then the
 * most frequent), requests, pauses, the session, then each stage's attempt
 * times (p50, p95, max). With no attempts (a run that failed or stopped
 * before any request), the session's line only, if it has one.
 */
const metricLines = Effect.gen(function*() {
  const outcomes = [...(yield* Metric.value(attemptOutcomes)).occurrences]
  const attempts = outcomes.reduce((sum, [, n]) => sum + n, 0)
  // the session is read before any request: its line stands without attempts
  if (attempts === 0) return yield* sessionLines
  const ordered = outcomes.sort(([a, x], [b, y]) =>
    (a === "ok" ? -1 : 0) - (b === "ok" ? -1 : 0) || y - x || a.localeCompare(b)
  )
  const byOutcome = yield* metricCounts(requests)
  const firstTry = countOf(byOutcome, "outcome", "first try")
  const retriedOk = countOf(byOutcome, "outcome", "retried ok")
  const outOfAttempts = countOf(byOutcome, "outcome", "out of attempts")
  const lines = [
    `${label("attempts")}${attempts}: ${ordered.map(([outcome, n]) => `${outcome} ${n}`).join(" · ")}`,
    `${label("requests")}${
      firstTry + retriedOk + outOfAttempts
    }: first try ${firstTry} · retried ok ${retriedOk} · out of attempts ${outOfAttempts}`,
    yield* pausesLine
  ]
  const rows: Array<string> = []
  for (const stage of ["list", "review", "book"]) {
    const time = yield* Metric.value(Metric.withAttributes(attemptTime, { stage }))
    if (time.count === 0) continue
    const at = (q: number) => time.quantiles.find(([quantile]) => quantile === q)?.[1]
    rows.push(`  ${stage.padEnd(6)}${[at(0.5), at(0.95), time.max].map((ms) => seconds(ms).padStart(9)).join("")}`)
  }
  lines.push(...(yield* sessionLines))
  if (rows.length > 0) lines.push(`${"latency".padEnd(8)}${["p50", "p95", "max"].map((q) => q.padStart(8)).join(" ")}`)
  return [...lines, ...rows]
})

/**
 * The publish: `published`, `upload failed: <reason>`, else (no
 * `--publish`, or a run that never got that far) `not published`.
 */
const publishOutcome = Effect.gen(function*() {
  const counts = yield* metricCounts(publishes)
  if (countOf(counts, "outcome", "published") > 0) return "published"
  const failed = counts.find((c) => c.attributes["outcome"] === "upload failed" && c.count > 0)
  return failed === undefined ? "not published" : `upload failed: ${failed.attributes["reason"] ?? ""}`
})

/**
 * How the run ended: as the run recorded it (`runEnds`, with its failure),
 * else (it never got that far) as the run log layer's scope ended.
 */
const outcomeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Effect.gen(function*() {
    const ends = (yield* Metric.value(runEnds)).occurrences
    if (ends.has("STOPPED")) return { outcome: "STOPPED" as const }
    if (ends.has("FAIL")) {
      const failed = (yield* metricCounts(failures)).filter(({ count }) => count > 0)
      // the newest page kept for the failure's page, standing for its mode
      // (so not an earlier challenge on a page that failed otherwise);
      // file names start with the time
      const keyOf = (attributes: Metric.Metric.AttributeSet) => `${attributes["mode"]} ${attributes["url"]}`
      const keys = new Set(
        failed.filter(({ attributes }) => attributes["url"] !== undefined).map(({ attributes }) => keyOf(attributes))
      )
      const rejected = (yield* metricCounts(rejectedKept))
        .filter(({ attributes, count }) => count > 0 && keys.has(keyOf(attributes)))
        .map(({ attributes }) => attributes["file"] ?? "")
        .sort()
        .at(-1)
      return {
        outcome: "FAIL" as const,
        failure: failed.map(({ attributes }) => attributes["key"]).join("; "),
        rejected
      }
    }
    if (ends.has("PASS")) return { outcome: "PASS" as const }
    if (Exit.isSuccess(exit)) return { outcome: "PASS" as const }
    if (Exit.hasInterrupts(exit)) return { outcome: "STOPPED" as const }
    const error = Cause.squash(exit.cause)
    return { outcome: "FAIL" as const, failure: error instanceof Error ? error.message : String(error) }
  })

/** Where a block goes, and how its lines are redacted (`run-log.ts`'s `redactor`). */
export type Target = { readonly file: string; readonly redact: (line: string) => string }

/** Appends `lines` to `file`, redacted, as one block; makes its directory if need be. */
export const append = ({ file, redact }: Target, lines: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    yield* fs.makeDirectory(paths.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, lines.map((line) => `${redact(line)}\n`).join(""), { flag: "a" })
  })

/** `memory    rss 312 MB · heap 48 MB`: bytes, as whole MB. */
const memoryLine = ({ rss, heap }: Memory) => {
  const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`
  return `${label("memory")}rss ${mb(rss)} · heap ${mb(heap)}`
}

/** What the process holds, in bytes: its resident set, and its JavaScript heap in use. */
export type Memory = { readonly rss: number; readonly heap: number }

/**
 * The block of the run that started at `start` and ends now, at `end`
 * (its scope ending with `exit`): its outcome, time, books written, the
 * publish, and the run's metrics; a failure adds its `failure` line; the
 * `memory` held then, last. Returns the lines and the level to log them at.
 */
export const ended = Effect.fn("RunsLog.ended")(function*(
  { start, end, exit, memory }: { start: number; end: number; exit: Exit.Exit<unknown, unknown>; memory: Memory }
) {
  const { outcome, failure, rejected } = yield* outcomeOf(exit)
  const books = (yield* Metric.value(booksWritten)).value
  const published = yield* publishOutcome
  const lines = [
    header(start, end, outcome, [...(books > 0 ? [`${books} books`] : []), published]),
    ...(yield* metricLines),
    ...(failure === undefined ? [] : [`${label("failure")}${failure}`]),
    ...(rejected === undefined ? [] : [`${label("rejected")}${rejected}`]),
    memoryLine(memory)
  ].map(oneLine)
  return {
    lines,
    level: outcome === "PASS" ? "Info" as const : outcome === "FAIL" ? "Error" as const : "Warn" as const
  }
})

/** The time of a logfmt line (`timestamp=2026-12-10T03:04:05.123Z …`), if it has one. */
const timeOf = (line: string | undefined) => {
  const millis = Date.parse(/timestamp=(\S+)/.exec(line ?? "")?.[1] ?? "")
  return Number.isNaN(millis) ? undefined : millis
}

/**
 * The block of a run that did not end, from the live log it left
 * (`text`, last written at `lastWrite`): its start (its first line's time),
 * its last write, and its last line.
 */
export const didNotEnd = ({ text, lastWrite }: { text: string; lastWrite: number }) => {
  const lines = text.split("\n").filter((line) => line !== "")
  return [
    header(timeOf(lines[0]), lastWrite, "DID NOT END", []),
    `${label("last log")}${lines.at(-1) ?? "(empty)"}`
  ].map(oneLine)
}
