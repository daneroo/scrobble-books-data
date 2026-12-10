import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Clock, Config, Effect, FileSystem, Layer, Logger, Path, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { changes, parse } from "./changes.ts"

/**
 * `bun run monitor`: what each scheduled run changed in the data, one block
 * per run appended to `changes.log` (never pruned), read with `tail`.
 *
 * - `before`, at the run's start: deletes the last "before", then takes a
 *   new one from `beforeSource` into `monitor/before.json`.
 * - `diff <exit-code>`, after the scrape ends on its own: appends the run's
 *   block, comparing the scrape's `goodreads.json` with `before.json`, then
 *   deletes `before.json`, so it is never used twice.
 *
 * It treats the data as plain JSON keyed by `id` (`changes.ts`) and imports
 * nothing from the rest of scrape-fx: removing it is deleting this directory
 * and its lines in the cron.
 */

/** The object the mirror reads (`.github/workflows/mirror-scrape-s3.yml`), where both scrapers publish. */
export const MIRROR_URL = "https://im-scrobble-books.s3.amazonaws.com/goodreads.json"

/** The S3 fetch gives up after this long, so the step ends well within the cron's limit. */
const FETCH_TIMEOUT = "30 seconds"

/** Where the monitor reads and writes: in scrape-fx's data directory (`data/scrape-fx/`). */
export const DATA_DIR = `${import.meta.dir}/../../../../data/scrape-fx`

/** The "before" document, as fetched, and where it came from: `S3 2026-12-09 04:23Z`. */
export type Before = { readonly document: string; readonly from: string }

/** No "before" could be had; `reason` says why, as `changes.log` shows it. */
export class BeforeFailed extends Schema.TaggedError<BeforeFailed>()("BeforeFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** A step could not do its work; already in `changes.log` when it got that far. */
export class MonitorFailed extends Schema.TaggedError<MonitorFailed>()("MonitorFailed", { reason: Schema.String }) {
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
 * Chosen (spec #103, P2): the public S3 object, fetched at the run's start
 * (a plain anonymous HTTPS GET of `MONITOR_BEFORE_URL`, by default the
 * object the mirror reads), its `Last-Modified` as where it came from.
 * While both scrapers publish to that object, it is the last good publish
 * of either; and it works from a fresh deployment, with nothing kept
 * locally.
 *
 * The alternative, once there is one writer: a local copy the monitor
 * keeps of the last good run's `goodreads.json`, no network needed.
 * Switching means changing only this function: `before` keeps what it
 * yields, and `diff` shows its `from`.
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

/** The monitor's files in `dataDir`. */
const files = (paths: Path.Path, dataDir: string) => {
  const dir = paths.join(dataDir, "monitor")
  return {
    dir,
    /** The "before" document, as fetched; only a valid one is kept. */
    before: paths.join(dir, "before.json"),
    /** Written before `before` is renamed into place. */
    pending: paths.join(dir, "before.json.pending"),
    /** `{ "from": … }`, or `{ "failed": … }`: what `diff` says of the "before". */
    meta: paths.join(dir, "before.meta.json"),
    output: paths.join(dataDir, "goodreads.json"),
    changes: paths.join(dataDir, "changes.log")
  }
}

/** `{ from }` or `{ failed }`, as `before` left it; `{}` if it left nothing readable. */
const MetaJson = Schema.fromJsonString(
  Schema.Struct({ from: Schema.optional(Schema.String), failed: Schema.optional(Schema.String) })
)

/**
 * `before`: deletes the last "before" (so a failed fetch never leaves it in
 * place), then keeps what `source` yields in `monitor/before.json` and where
 * it came from beside it, if it is a list of entries with an `id`. A failure
 * is kept as the reason `diff` gives, and fails the step (exit 1).
 */
export const before = Effect.fn("Monitor.before")(
  function*(dataDir: string, source: Effect.Effect<Before, BeforeFailed>) {
    const fs = yield* FileSystem.FileSystem
    const at = files(yield* Path.Path, dataDir)
    yield* fs.makeDirectory(at.dir, { recursive: true })
    for (const file of [at.before, at.pending, at.meta]) yield* fs.remove(file, { force: true })
    const fetched = yield* source.pipe(
      Effect.flatMap(({ document, from }) => {
        const parsed = parse(document)
        return "reason" in parsed
          ? Effect.fail(new BeforeFailed({ reason: `${from}: ${parsed.reason}` }))
          : Effect.succeed({ document, from, count: parsed.entries.length })
      }),
      Effect.tapError((e) => fs.writeFileString(at.meta, JSON.stringify({ failed: e.reason })))
    )
    yield* fs.writeFileString(at.pending, fetched.document)
    yield* fs.writeFileString(at.meta, JSON.stringify({ from: fetched.from }))
    yield* fs.rename(at.pending, at.before)
    yield* Effect.logInfo(`before: ${fetched.from}, ${fetched.count} books → ${at.before}`)
  }
)

/** Appends `lines` to `changes.log` as one block, and logs them: `WARN:` lines as warnings. */
const append = (file: string, lines: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(file, lines.map((line) => `${line}\n`).join(""), { flag: "a" })
    for (const line of lines) {
      yield* line.startsWith("WARN:") ? Effect.logWarning(line) : Effect.logInfo(line)
    }
  })

/** The entries of `file`, or why not. */
const entriesOf = (file: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(file))) return { reason: "missing" } as const
    return parse(yield* fs.readFileString(file))
  })

/**
 * `diff <exit-code>`: appends the run's block to `changes.log` (append
 * only), its header the time now:
 * - the scrape failed (`exit` not 0): `scrape failed (exit N): no new data`
 * - no `before.json`: `no before: <why>`, as `before` kept it
 * - else what changed from `before.json` to `goodreads.json` (`changes.ts`),
 *   or `no changes`
 *
 * An unreadable `goodreads.json` is said in the block and fails the step.
 * Then, whatever the block, `before.json` and its meta file are deleted, so
 * a later diff whose `before` never ran says no before, never reusing this
 * one.
 */
export const diff = Effect.fn("Monitor.diff")(function*(dataDir: string, exit: number) {
  const fs = yield* FileSystem.FileSystem
  const at = files(yield* Path.Path, dataDir)
  const block = Effect.gen(function*() {
    const header = `--- ${minute(yield* Clock.currentTimeMillis)}`
    if (exit !== 0) return yield* append(at.changes, [`${header}  scrape failed (exit ${exit}): no new data`])
    const meta = yield* fs.readFileString(at.meta).pipe(
      Effect.flatMap(Schema.decodeEffect(MetaJson)),
      Effect.orElseSucceed(() => ({ from: undefined, failed: undefined }))
    )
    const old = yield* entriesOf(at.before)
    if ("reason" in old || meta.from === undefined) {
      const why = meta.failed ??
        ("reason" in old && old.reason !== "missing" ? `before.json: ${old.reason}` : undefined) ??
        "no before.json (the before step did not end)"
      return yield* append(at.changes, [`${header}  no before: ${why}`])
    }
    const now = yield* entriesOf(at.output)
    if ("reason" in now) {
      const reason = `goodreads.json: ${now.reason}`
      yield* append(at.changes, [`${header}  no new data: ${reason}`])
      return yield* new MonitorFailed({ reason })
    }
    const counts = `before: ${meta.from}, ${old.entries.length} books → ${now.entries.length} books`
    const { warnings, lines } = changes(old.entries, now.entries)
    if (warnings.length + lines.length === 0) return yield* append(at.changes, [`${header}  ${counts}  no changes`])
    return yield* append(at.changes, [`${header}  ${counts}`, ...warnings, ...lines])
  })
  return yield* block.pipe(
    Effect.ensuring(
      Effect.forEach([at.before, at.pending, at.meta], (file) => fs.remove(file, { force: true }).pipe(Effect.ignore), {
        discard: true
      })
    )
  )
})

/** Logs a step's failure (`<step>: <why>`, exit 1): the process reports none itself. */
const reported = (step: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapCause((cause) => {
      const error = Cause.squash(cause)
      return Effect.logError(`${step}: ${error instanceof Error ? error.message : String(error)}`)
    })
  )

/** `bun run monitor`, on `dataDir` (scrape-fx's data directory), its "before" from `source`. */
export const command = (
  { dataDir = DATA_DIR, source = beforeSource }: {
    dataDir?: string
    source?: Effect.Effect<Before, BeforeFailed>
  } = {}
) =>
  Command.make("monitor").pipe(
    Command.withDescription(
      "What each scheduled run changed in the data: one block per run appended to data/scrape-fx/changes.log (kept forever, never pruned). The cron runs before, then the scrape, then diff with the scrape's exit code; each also runs by hand. The data is plain JSON: a list of entries keyed by id."
    ),
    Command.withSubcommands([
      Command.make("before", {}, () => before(dataDir, source).pipe(reported("before"))).pipe(
        Command.withDescription(
          `At a run's start: deletes data/scrape-fx/monitor/before.json, then fetches the public S3 object (a plain anonymous GET of MONITOR_BEFORE_URL, default ${MIRROR_URL}, at most ${FETCH_TIMEOUT}) into it, keeping its Last-Modified. Exit 1, and no before.json, when the fetch fails or the object is not a list of entries with an id; diff then says why.`
        )
      ),
      Command.make(
        "diff",
        {
          exit: Argument.Int("exit-code").pipe(Argument.withDescription("The scrape's exit code (0: it passed)."))
        },
        ({ exit }) => diff(dataDir, exit).pipe(reported("diff"))
      ).pipe(
        Command.withDescription(
          "After the scrape ends on its own: appends one block to data/scrape-fx/changes.log. A non-zero exit code: \"scrape failed (exit N): no new data\". No before.json: \"no before: <why>\". Otherwise data/scrape-fx/goodreads.json against before.json: \"no changes\", or a header (time, the before's source and Last-Modified, book counts), WARN: lines first (more than 10 books added or removed, or one field changed on more than 50 books; also logged as warnings, never stopping anything), + added and ~ changed (each changed field on its own line, old → new; a list, an object or a string over 80 characters only as its length) in the new file's order, then - removed, titles cut at 30 characters, then \"order: N moved\" for books that moved relative to the others, with their old and new positions. Line breaks and other control characters in titles and values are escaped (\\n). Then, whatever the block, deletes before.json, so a diff with no before step since says no before."
        )
      )
    ])
  )

if (import.meta.main) {
  command().pipe(
    Command.run({ version: "0.0.0" }),
    // the entry point: its logger (logfmt, as the cron's) and the platform
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
    Effect.provide(Layer.merge(Logger.layer([Logger.consoleLogFmt]), BunServices.layer)),
    // each step logs its own failure
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
