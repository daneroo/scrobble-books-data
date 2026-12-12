import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, ConfigProvider, Duration, Effect, FileSystem, Layer, type Path, References } from "effect"
import { Command } from "effect/cli"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { ScrapeError } from "./errors.ts"
import { PATHS } from "./main.ts"
import { metricCounts, rejectedKept } from "./monitoring.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { RejectedPages } from "./rejected-pages.ts"
import { RequestPolicy } from "./request-policy.ts"
import { scrape } from "./scrape.ts"
import { Session } from "./session.ts"

/**
 * The scrape recording: every page of one scrape of Goodreads in `pages/`,
 * and the `goodreads.json` made from them. `record` builds the next one in
 * `<dir>.new/`; `replay` writes its own output in `<dir>-replay/`.
 */
export const RECORDING = resolve(import.meta.dir, "../../../data/e2e")

const failed = (mode: string, detail: string, step = "setup") => new ScrapeError({ step, mode, detail })

/** Deletes `dir` and all it holds, if it is there. */
const removed = (dir: string) =>
  Effect.gen(function*() {
    yield* (yield* FileSystem.FileSystem).remove(dir, { recursive: true, force: true })
  }).pipe(Effect.mapError((e) => failed("error", e.message)))

/** `1461 books, 2937 pages, 6.0 s`: what a scrape read, and the time it took. */
const summary = (took: Duration.Duration, run: Effect.Success<ReturnType<typeof scrape>>) =>
  `${run.books} books, ${run.pages + run.reviewPages + run.bookPages} pages, ${Duration.toSeconds(took).toFixed(1)} s`

/** What `scrape` runs on: the request policy over `pages`; `goodreads.json` written to `output`, CUE first. */
const scraping = <E, R>(pages: Layer.Layer<PageSource, E, R>, output: string) =>
  Layer.mergeAll(RequestPolicy.layer.pipe(Layer.provide(pages)), Outputs.layer({ path: output }))

/**
 * What `replay` runs on: the recording's pages through `PageSource.saved`,
 * with no session and no rate cap (nothing is fetched); `goodreads.json`
 * written to `<dir>-replay/`.
 */
export const replaying = (dir: string) =>
  scraping(PageSource.saved(`${dir}/pages`), `${dir}-replay/goodreads.json`).pipe(
    Layer.provide(Session.none),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none" })))
  )

/**
 * `scrape` on the recording in `dir`, offline, then its `goodreads.json`
 * compared with the recording's by `cmp`. No recording (no `pages/` or no
 * `goodreads.json`) fails as `no-recording` before anything is written.
 * Logs only errors while it scrapes, so a passing replay prints one line.
 * Identical: `<dir>-replay/` is deleted. Different: fails as `different`,
 * with `cmp`'s line and both paths; `<dir>-replay/` is kept, until the next
 * replay deletes it first. Run on `replaying(dir)`.
 *
 * Wanted later: show a difference entry by entry through change capture
 * (`src/change-capture/`), not only where `cmp` finds the first one.
 */
export const replay = Effect.fn("replay")(function*(dir: string) {
  const [recorded, output] = [`${dir}/goodreads.json`, `${dir}-replay/goodreads.json`]
  const missing = [`${dir}/pages`, recorded].find((needed) => !existsSync(needed))
  if (missing !== undefined) return yield* failed("no-recording", `${missing} is missing: run bun run e2e record first`)
  yield* removed(`${dir}-replay`)
  // any user will do: saved list pages are named by number only
  const run = yield* scrape("saved").pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
  const { exitCode, stdout } = Bun.spawnSync(["cmp", recorded, output])
  if (exitCode !== 0) {
    return yield* failed("different", `${stdout.toString().trim()}; recording ${recorded}, replay ${output}`, "outputs")
  }
  yield* removed(`${dir}-replay`)
  return run
})

/**
 * What `record` runs on: the pages from `fetched`, each also saved in
 * `<dir>.new/pages/` (`PageSource.saving`), under the request policy and
 * settings from the config; `goodreads.json` written to `<dir>.new/`. A
 * `<dir>.new/` left by a failed or stopped record is deleted first.
 */
export const recording = (
  dir: string,
  fetched: Layer.Layer<PageSource, Config.ConfigError, Session | FileSystem.FileSystem | Path.Path>
) =>
  Layer.unwrap(
    removed(`${dir}.new`).pipe(Effect.as(
      scraping(PageSource.saving(`${dir}.new/pages`).pipe(Layer.provide(fetched)), `${dir}.new/goodreads.json`)
    ))
  )

/**
 * One scrape for `user`, as `scrape` does it but never published and with
 * no run log, then `<dir>.new/` swapped in for the recording in `dir`: the
 * previous one is moved into it, and deleted once it is in place. A
 * failure leaves `dir` as it was. Returns the rejected pages kept, if any.
 * Run on `recording(dir, …)`.
 */
export const record = Effect.fn("record")(function*(dir: string, user: string) {
  const fs = yield* FileSystem.FileSystem
  const moved = (from: string, to: string) =>
    fs.rename(from, to).pipe(Effect.mapError((e) => failed("error", e.message)))
  const run = yield* scrape(user)
  // not stopped halfway: between the two moves, the recording is only in <dir>.new/previous
  yield* Effect.uninterruptible(Effect.gen(function*() {
    if (existsSync(dir)) yield* moved(dir, `${dir}.new/previous`)
    yield* moved(`${dir}.new`, dir)
  }))
  yield* removed(`${dir}/previous`)
  const rejected = (yield* metricCounts(rejectedKept)).filter(({ count }) => count > 0)
  return { run, rejected: rejected.map(({ attributes }) => attributes["file"] ?? "") }
})

const replayCommand = Command.make("replay", {}, () =>
  Effect.gen(function*() {
    const [took, run] = yield* Effect.timed(replay(RECORDING))
    yield* Effect.log(`replay: ${summary(took, run)}: identical`)
  })).pipe(
    Command.provide(replaying(RECORDING)),
    Command.withDescription(
      "The scraper offline on the scrape recording in data/e2e/: writes its goodreads.json to data/e2e-replay/ (CUE first) and compares it with the recording's. Identical: one line, data/e2e-replay/ deleted, exit 0. Different: where the first difference is and both paths, data/e2e-replay/ kept until the next replay, exit 1. No recording: run bun run e2e record first."
    ),
    Command.withShortDescription("The scraper offline on the scrape recording: identical or not")
  )

const recordCommand = Command.make("record", {}, () =>
  Effect.gen(function*() {
    const [took, { run, rejected }] = yield* Effect.timed(record(RECORDING, yield* Config.String("GOODREADS_USER")))
    const kept = rejected.length === 0 ? "" : `; rejected pages kept: ${rejected.join(", ")}`
    yield* Effect.log(`record: ${summary(took, run)}: recording in ${RECORDING}${kept}`)
  })).pipe(
    Command.provide(
      recording(RECORDING, PageSource.live.pipe(Layer.provide(RejectedPages.layer(PATHS.rejected)))).pipe(
        Layer.provide(Session.saved)
      )
    ),
    Command.withDescription(
      "One real scrape of Goodreads, as scraper run does it (the saved session, GOODREADS_USER from secrets/GOODREADS.env, every setting from the environment: src/config.ts), saving every page in data/e2e.new/ with the goodreads.json made from them (CUE first), then swapped in for the scrape recording in data/e2e/, the previous one deleted. Never publishes; logs only to the terminal, no runs.log or changes.log. A failure leaves data/e2e/ as it was; the next record deletes data/e2e.new/ first. Rejected pages go to data/scrape/rejected/, as for any scrape, and the last line names them."
    ),
    Command.withShortDescription("A real scrape of Goodreads, saved as the new scrape recording")
  )

export const command = Command.make("e2e").pipe(
  Command.withDescription(
    "The offline end-to-end test of content: replay runs the scraper on the scrape recording in data/e2e/ and checks its goodreads.json is identical to the recording's; record takes a new recording from Goodreads."
  ),
  Command.withSubcommands([replayCommand, recordCommand])
)

if (import.meta.main) {
  command.pipe(Command.run({ version: "0.0.0" }), Effect.provide(BunServices.layer), BunRuntime.runMain)
}
