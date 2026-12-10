import { Cause, Effect, Exit, FileSystem, Metric, Path } from "effect"
import { attemptOutcomes, attemptTime, booksWritten, failures, pauses, runEnds, uploads } from "./monitoring.ts"

/**
 * `runs.log`: one block per run, appended, never pruned, read with `tail`.
 * Its only caller is the run log layer (`run-log.ts`), at its two points:
 * a run's end (`ended`), and a run's start when the last run left its
 * `scrape.log` behind (`didNotEnd`). Each returns the block's lines, which
 * the layer also logs, so stdout, the run's log and `runs.log` say the same;
 * each line is first passed through the layer's `redact`, as the loggers.
 *
 * ```text
 * --- 2026-12-10 03:04Z → 03:26Z  PASS 22m 24s  1464 books  published
 * attempts  2965: ok 2943 · timeout 20 · waf-challenge 2
 * pauses    2
 * latency      p50      p95      max
 *   list     4.502s   6.066s   6.066s
 *   review   0.609s   1.014s  15.009s
 *   book     1.333s   1.778s   8.464s
 * ```
 *
 * Times in UTC; a line with no data is left out (no attempts: no
 * `attempts`, `pauses` or `latency`).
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

/** A line's label, padded so the values line up: `attempts  `. */
const label = (name: string) => name.padEnd(10)

/** `4.502s`: milliseconds as seconds, three decimals. */
const seconds = (millis: number | undefined) => millis === undefined ? "-" : `${(millis / 1000).toFixed(3)}s`

/**
 * The lines from the run's metrics: attempts by outcome (`ok` first, then the
 * most frequent), pauses, then each stage's attempt times (p50, p95, max).
 */
const metricLines = Effect.gen(function*() {
  const outcomes = [...(yield* Metric.value(attemptOutcomes)).occurrences]
  const attempts = outcomes.reduce((sum, [, n]) => sum + n, 0)
  if (attempts === 0) return []
  const ordered = outcomes.sort(([a, x], [b, y]) =>
    (a === "ok" ? -1 : 0) - (b === "ok" ? -1 : 0) || y - x || a.localeCompare(b)
  )
  const lines = [
    `${label("attempts")}${attempts}: ${ordered.map(([outcome, n]) => `${outcome} ${n}`).join(" · ")}`,
    `${label("pauses")}${(yield* Metric.value(pauses)).count}`
  ]
  const rows: Array<string> = []
  for (const stage of ["list", "review", "book"]) {
    const time = yield* Metric.value(Metric.withAttributes(attemptTime, { stage }))
    if (time.count === 0) continue
    const at = (q: number) => time.quantiles.find(([quantile]) => quantile === q)?.[1]
    rows.push(`  ${stage.padEnd(6)}${[at(0.5), at(0.95), time.max].map((ms) => seconds(ms).padStart(9)).join("")}`)
  }
  if (rows.length > 0) lines.push(`${"latency".padEnd(8)}${["p50", "p95", "max"].map((q) => q.padStart(8)).join(" ")}`)
  return [...lines, ...rows]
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
      const failure = [...(yield* Metric.value(failures)).occurrences.keys()].join("; ")
      return { outcome: "FAIL" as const, failure }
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
const append = ({ file, redact }: Target, lines: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    yield* fs.makeDirectory(paths.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, lines.map((line) => `${redact(line)}\n`).join(""), { flag: "a" })
  })

/**
 * The block of the run that started at `start` and ends now, at `end`
 * (its scope ending with `exit`), appended to `target`: its outcome, time,
 * books written, the publish, and the run's metrics; a failure adds its
 * `failure` line. Returns the lines and the level to log them at.
 */
export const ended = Effect.fn("RunsLog.ended")(function*(
  target: Target,
  { start, end, exit }: { start: number; end: number; exit: Exit.Exit<unknown, unknown> }
) {
  const { outcome, failure } = yield* outcomeOf(exit)
  const books = (yield* Metric.value(booksWritten)).value
  const published = (yield* Metric.value(uploads)).count > 0 ? "published" : "not published"
  const lines = [
    header(start, end, outcome, [...(books > 0 ? [`${books} books`] : []), published]),
    ...(yield* metricLines),
    ...(failure === undefined ? [] : [`${label("failure")}${failure}`])
  ]
  yield* append(target, lines)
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
 * The block of a run that did not end, from the `scrape.log` it left
 * (`text`, last written at `lastWrite`), appended to `target`: its start
 * (its first line's time), its last write, and its last line.
 */
export const didNotEnd = Effect.fn("RunsLog.didNotEnd")(function*(
  target: Target,
  { text, lastWrite }: { text: string; lastWrite: number }
) {
  const lines = text.split("\n").filter((line) => line !== "")
  const block = [
    header(timeOf(lines[0]), lastWrite, "DID NOT END", []),
    `${label("last log")}${lines.at(-1) ?? "(empty)"}`
  ]
  yield* append(target, block)
  return block
})
