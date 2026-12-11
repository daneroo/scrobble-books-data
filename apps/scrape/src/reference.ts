import { BunRuntime, BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect, FileSystem, Layer, Path, Stream } from "effect"
import { Argument, Command } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ScrapeError } from "./errors.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { RequestPolicy } from "./request-policy.ts"
import { scrape } from "./scrape.ts"
import { Session } from "./session.ts"

/**
 * The user in the list pages' URLs offline: any will do, as the old app's
 * saved-page names leave it out (`list-pNN.html`).
 */
const SAVED_USER = "saved"

/**
 * What `reproduce` runs on: a saved run's pages (`<dir>/pages/`) through
 * `PageSource.saved`, under the run's `RequestPolicy`, with no rate cap
 * (nothing is fetched) and no session to check; `goodreads.json` written to
 * `out`, CUE first, by `Outputs`.
 */
export const offline = ({ dir, out }: { dir: string; out: string }) =>
  Layer.unwrap(Effect.gen(function*() {
    const paths = yield* Path.Path
    return Layer.mergeAll(
      RequestPolicy.layer.pipe(
        Layer.provide(PageSource.saved(paths.join(dir, "pages"))),
        Layer.provide(Session.none),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none" })))
      ),
      Outputs.layer({ path: out })
    )
  }))

/** `cmp expected actual`: its exit code and what it printed. */
const cmp = (expected: string, actual: string) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make("cmp", [expected, actual]))
    const [code, printed] = yield* Effect.all(
      [handle.exitCode, handle.all.pipe(Stream.decodeText(), Stream.mkString)],
      { concurrency: "unbounded" }
    )
    return { code, printed: printed.trim() }
  }).pipe(
    Effect.scoped,
    Effect.mapError((e) => new ScrapeError({ step: "outputs", mode: "error", detail: `cmp: ${e.message}` }))
  )

/**
 * The reference run, reproduced offline: the new app's `scrape` on the
 * pages a run of the old app saved (`<dir>/pages/`, as `--save-pages` leaves
 * `data/scrape/pages/`), its `goodreads.json` written to `out` (CUE first),
 * then `cmp`'d with that run's (`<dir>/goodreads.json`). Fails as
 * `no-reference` if either is missing, before anything is written; `same`
 * is whether `cmp` exits 0, `cmp` what it printed. Run on `offline` for
 * the same `dir` and `out`.
 */
export const reproduce = Effect.fn("reproduce")(function*({ dir, out }: { dir: string; out: string }) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const pages = paths.join(dir, "pages")
  const expected = paths.join(dir, "goodreads.json")
  for (const needed of [pages, expected]) {
    const there = yield* fs.exists(needed).pipe(Effect.orElseSucceed(() => false))
    if (!there) {
      return yield* new ScrapeError({ step: "setup", mode: "no-reference", detail: `${needed} is missing` })
    }
  }
  const run = yield* scrape(SAVED_USER)
  const { code, printed } = yield* cmp(expected, out)
  return { run, same: code === 0, cmp: printed }
})

const command = Command.make(
  "reference",
  {
    dir: Argument.Directory("dir", { mustExist: true }).pipe(
      Argument.withDescription("a saved run: pages/ as the old app's --save-pages leaves it, and goodreads.json")
    ),
    out: Argument.String("out").pipe(
      Argument.withDescription("where the new app writes its goodreads.json")
    )
  },
  (args) => report(args)
).pipe(
  Command.provide(offline),
  Command.withDescription("The new app, offline on a saved run's pages; its goodreads.json cmp'd with the run's")
)

/** `reproduce`, logged: what ran, then the same bytes, or a failure with what `cmp` said. */
const report = Effect.fn("report")(function*({ dir, out }: { dir: string; out: string }) {
  const { run, same, cmp } = yield* reproduce({ dir, out })
  yield* Effect.log(
    `offline on ${dir}/pages: ${run.books} books, ${run.pages} list pages, ${run.reviewPages} review pages, `
      + `${run.bookPages} book pages; CUE passed; wrote ${out}`
  )
  if (same) return yield* Effect.log(`cmp ${dir}/goodreads.json ${out}: byte-identical`)
  return yield* new ScrapeError({
    step: "outputs",
    mode: "not-the-same",
    detail: `cmp ${dir}/goodreads.json ${out}: ${cmp}`
  })
})

if (import.meta.main) {
  command.pipe(Command.run({ version: "0.0.0" }), Effect.provide(BunServices.layer), BunRuntime.runMain)
}
