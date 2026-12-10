import { Context, Effect, FileSystem, Layer, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Goodreads } from "./domain/goodreads.ts"
import { cueFailureDetail, serialize } from "./domain/outputs.ts"
import { domain, ScrapeError } from "./errors.ts"
import { increment, outputs } from "./monitoring.ts"

/** The CUE schema for `goodreads.json`, the repo's (`cue/check-goodreads.cue`). */
export const GOODREADS_CUE = `${import.meta.dir}/../../../cue/check-goodreads.cue`

/** Where a run's output goes. */
export class Outputs extends Context.Service<Outputs, {
  /**
   * Writes `goodreads` with the copied writer to a staged file beside the
   * output, runs `cue vet` on it, and only then renames it over the output.
   * Any failure, a CUE failure (`cue-failure`) included, or an interruption,
   * leaves the output as it was; the staged file is always deleted.
   */
  write(goodreads: Goodreads): Effect.Effect<void, ScrapeError>
}>()("scrape-fx/Outputs") {
  /**
   * `goodreads.json` at `path`, checked against `cueSchema` (by default the
   * repo's); files through `FileSystem`, `cue` through `ChildProcessSpawner`.
   */
  static readonly layer = ({ path, cueSchema = GOODREADS_CUE }: { path: string; cueSchema?: string }) =>
    Layer.effect(
      Outputs,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const failed = (mode: string, detail: string) => new ScrapeError({ step: "outputs", mode, detail })

        /** `cue vet <schema> <file>`: fails as `cue-failure` unless it exits 0. */
        const vet = (file: string) =>
          Effect.gen(function*() {
            const handle = yield* spawner.spawn(
              ChildProcess.make("cue", ["vet", cueSchema, file], { stdout: "ignore" })
            ).pipe(Effect.mapError((e) => failed("cue-failure", `could not run cue: ${e.message}`)))
            return yield* Effect.all(
              [handle.exitCode, handle.stderr.pipe(Stream.decodeText(), Stream.mkString)],
              { concurrency: "unbounded" }
            ).pipe(Effect.mapError((e) => failed("cue-failure", `cue: ${e.message}`)))
          }).pipe(
            Effect.scoped,
            Effect.flatMap(([code, stderr]) =>
              code === 0 ? Effect.void : Effect.fail(failed("cue-failure", cueFailureDetail(stderr)))
            )
          )

        const write = Effect.fn("Outputs.write")(function*(goodreads: Goodreads) {
          const text = yield* domain("outputs", () => serialize(goodreads))
          const dir = paths.dirname(path)
          yield* fs.makeDirectory(dir, { recursive: true })
          // beside the output, so the rename stays on one file system;
          // named .json so CUE reads it as JSON; deleted with its scope
          const staged = yield* fs.makeTempFileScoped({ directory: dir, prefix: ".goodreads-", suffix: ".json" })
          yield* fs.writeFileString(staged, text)
          yield* vet(staged)
          yield* increment(outputs, { outcome: "validated" })
          yield* fs.rename(staged, path)
          yield* increment(outputs, { outcome: "written" })
        }, (effect) =>
          effect.pipe(
            Effect.scoped,
            Effect.catchTag("PlatformError", (e) => Effect.fail(failed("error", e.message)))
          ))

        return Outputs.of({ write })
      })
    )
}
