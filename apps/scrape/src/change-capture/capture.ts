import { Cause, Clock, Config, Effect, Exit, FileSystem, type Result, Schema } from "effect"
import { changes, type Entry, parse } from "./changes.ts"

/**
 * Change capture: what each run changed in the published data, one block
 * per run appended to `changes.log` (never pruned), read with `tail`.
 *
 * `captureChanges` wraps the work of a run: the "before" is taken when the
 * run starts and kept in memory, the "after" is the value the work returns.
 * It treats the data as plain JSON entries keyed by `id` (`changes.ts`) and
 * imports nothing from the rest of the app: removing it is deleting this
 * directory and its line in the run (`main.ts`).
 */

/** The object the mirror reads (`.github/workflows/mirror-scrape-s3.yml`), where the scraper publishes. */
export const MIRROR_URL = "https://im-scrobble-books.s3.amazonaws.com/goodreads.json"

/** The S3 fetch gives up after this long: the work waits for it. */
export const FETCH_TIMEOUT = "30 seconds"

/** The "before" document, as fetched, and where it came from: `S3 2026-12-09 04:23Z`. */
export type Before = { readonly document: string; readonly from: string }

/** No "before" could be had; `reason` says why, as `changes.log` shows it. */
export class BeforeFailed extends Schema.TaggedError<BeforeFailed>()("BeforeFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** `2026-12-10 03:04Z`. */
const minute = (millis: number) => new Date(millis).toISOString().slice(0, 16).replace("T", " ") + "Z"

/**
 * The source of the "before", the document a run's changes are measured
 * from: the one place that decides it.
 *
 * The public S3 object, fetched at the run's start (a plain anonymous HTTPS
 * GET of `MONITOR_BEFORE_URL`, by default the object the mirror reads), its
 * `Last-Modified` as where it came from: the last good publish, and it
 * works from a fresh deployment, with nothing kept locally.
 *
 * The alternative: the last good run's `goodreads.json`, kept locally or in
 * memory, no network needed. Switching means changing only this function:
 * `captureChanges` takes what it yields, and its block shows its `from`.
 */
export const beforeSource: Effect.Effect<Before, BeforeFailed> = Effect.gen(function*() {
  const url = yield* Config.String("MONITOR_BEFORE_URL").pipe(Config.withDefault(MIRROR_URL))
  const failed = (why: string) => new BeforeFailed({ reason: `S3 fetch failed (${why})` })
  const response = yield* Effect.tryPromise({
    try: (signal) => fetch(url, { signal }),
    catch: (e) => failed(e instanceof Error ? e.message : String(e))
  })
  if (!response.ok) return yield* failed(`HTTP ${response.status}`)
  const document = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: (e) => failed(e instanceof Error ? e.message : String(e))
  })
  const modified = Date.parse(response.headers.get("last-modified") ?? "")
  return { document, from: Number.isNaN(modified) ? "S3 (no Last-Modified)" : `S3 ${minute(modified)}` }
}).pipe(
  Effect.timeoutOrElse({
    duration: FETCH_TIMEOUT,
    orElse: () => Effect.fail(new BeforeFailed({ reason: `S3 fetch failed (no answer in ${FETCH_TIMEOUT})` }))
  }),
  Effect.catchTag("ConfigError", (e) => Effect.fail(new BeforeFailed({ reason: `MONITOR_BEFORE_URL: ${e.message}` })))
)

/** The "before" as entries, and where it came from. */
type Taken = { readonly entries: ReadonlyArray<Entry>; readonly from: string }

/**
 * The "before" from `source`, if it is a list of entries with an `id`, and
 * logged; else why not, logged as a warning. It never fails: the work goes
 * on without a "before".
 */
const take = (source: Effect.Effect<Before, BeforeFailed>) =>
  source.pipe(
    Effect.flatMap(({ document, from }) => {
      const parsed = parse(document)
      return "reason" in parsed
        ? Effect.fail(new BeforeFailed({ reason: `${from}: ${parsed.reason}` }))
        : Effect.succeed<Taken>({ entries: parsed.entries, from })
    }),
    Effect.tap(({ entries, from }) => Effect.logInfo(`before: ${from}, ${entries.length} books`)),
    Effect.tapError((e) => Effect.logWarning(`before: none: ${e.reason}`)),
    Effect.result
  )

/** A failure's message, on one line as `changes.log` shows it. */
const why = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return (error instanceof Error ? error.message : String(error)).replaceAll(/\s*\n\s*/g, " ")
}

/**
 * The block of a run that ended with `exit`, its header the time now:
 * - stopped (interrupted): `run stopped: nothing published`
 * - failed: `run failed (<its message>): nothing published`
 * - no "before": `no before: <why>`
 * - else what changed from the "before" to the value the work returned
 *   (`changes.ts`), or `no changes`
 */
const block = (
  exit: Exit.Exit<ReadonlyArray<Entry>, unknown>,
  before: Result.Result<Taken, BeforeFailed> | undefined
) =>
  Effect.gen(function*() {
    const header = `--- ${minute(yield* Clock.currentTimeMillis)}`
    if (Exit.isFailure(exit)) {
      return Exit.hasInterrupts(exit)
        ? [`${header}  run stopped: nothing published`]
        : [`${header}  run failed (${why(exit.cause)}): nothing published`]
    }
    if (before === undefined) return [`${header}  no before: the run ended before it was taken`]
    if (before._tag === "Failure") return [`${header}  no before: ${before.failure.reason}`]
    const { entries: old, from } = before.success
    const now = exit.value
    const counts = `before: ${from}, ${old.length} books → ${now.length} books`
    const { warnings, lines } = changes(old, now)
    if (warnings.length + lines.length === 0) return [`${header}  ${counts}  no changes`]
    return [`${header}  ${counts}`, ...warnings, ...lines]
  })

/** Appends `lines` to `file` as one block, and logs them: `WARN:` lines as warnings. */
const append = (file: string, lines: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(file, lines.map((line) => `${line}\n`).join(""), { flag: "a" })
    for (const line of lines) {
      yield* line.startsWith("WARN:") ? Effect.logWarning(line) : Effect.logInfo(line)
    }
  })

/**
 * Change capture around `work`: takes the "before" from `before` when the
 * run starts (a failure kept as the reason, never stopping the work), runs
 * `work`, then appends one block to `log` (`block`), however the run ended,
 * stopped included. A block that cannot be appended is logged as an error;
 * it never changes how the run ends.
 */
export const captureChanges =
  ({ log, before }: { log: string; before: Effect.Effect<Before, BeforeFailed> }) =>
  <A extends ReadonlyArray<Entry>, E, R>(work: Effect.Effect<A, E, R>) =>
    // a "before" of its own for each run of the returned effect
    Effect.suspend(() => {
      let taken: Result.Result<Taken, BeforeFailed> | undefined
      return Effect.gen(function*() {
        taken = yield* take(before)
        return yield* work
      }).pipe(
        Effect.onExit((exit) =>
          block(exit, taken).pipe(
            Effect.flatMap((lines) => append(log, lines)),
            Effect.catch((e) => Effect.logError(`changes.log: could not append the run's block: ${e.message}`))
          )
        )
      )
    })
