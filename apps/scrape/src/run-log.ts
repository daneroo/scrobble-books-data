import { Clock, Effect, FileSystem, Layer, Logger, LogLevel, Option, Path, References } from "effect"
import * as config from "./config.ts"
import * as RunsLog from "./runs-log.ts"

/** The log of the run under way, in the logs directory. */
export const LIVE_LOG = "run.log"

/**
 * Leftover log names from runs older than `run.log`: a `scrape.log` still
 * gets its `DID NOT END` block; `scrape-until-…` archives are deleted.
 */
const OLD_LIVE_LOG = "scrape.log"
const OLD_ARCHIVE = /^scrape-until-.*\.log$/

/**
 * The memory the process holds now, after a forced garbage collection
 * (`Bun.gc(true)`): its resident set and its JavaScript heap in use, in
 * bytes.
 */
const memoryNow = Effect.sync(() => {
  Bun.gc(true)
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heap: heapUsed }
})

/** `2026-11-14T23-42-13Z`: an ISO time to the second, safe in a file name. */
const fileTime = (millis: number) => new Date(millis).toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-")

/**
 * Replaces each of `secrets` (and its URL-encoded form) with `[redacted]`.
 */
export const redactor = (secrets: ReadonlyArray<string>) => {
  const values = secrets
    .flatMap((value) => [value, encodeURIComponent(value)])
    .filter((value) => value !== "")
    .sort((a, b) => b.length - a.length)
  return (line: string) => values.reduce((text, value) => text.replaceAll(value, "[redacted]"), line)
}

/**
 * Deletes every file in `dir` but the last `kept`, newest by modification
 * time (then by name).
 */
export const pruneLogs = Effect.fn("pruneLogs")(function*(dir: string, kept: number) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const names = yield* fs.readDirectory(dir)
  const files = yield* Effect.forEach(names, (name) =>
    fs.stat(paths.join(dir, name)).pipe(
      Effect.map((info) => ({ name, mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() }) }))
    ))
  const newestFirst = [...files].sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
  yield* Effect.forEach(
    newestFirst.slice(kept),
    (file) => fs.remove(paths.join(dir, file.name), { recursive: true, force: true }),
    { discard: true }
  )
})

/**
 * One run's loggers, for as long as the layer lives (the run provides it
 * to itself, so each run has its own): every line, in logfmt (time,
 * level, message, its log spans' times, its annotations), with `secrets`
 * redacted,
 * - to stdout from `Info` up: the run's progress, retries, timeouts,
 *   pauses, timings and failures, live (`docker logs`);
 * - to `dir/run.log`, every level, the per-attempt `Debug` lines included
 *   (`Logger.toFile`). When the layer ends, the file is flushed, renamed
 *   `run-until-<end>.log`, and all but the last `SCRAPE_LOGS_KEPT`
 *   (`config.logsKept`, read when the layer is built, default 100) files
 *   in `dir` are deleted. A `run.log` (or an older `scrape.log`) a run left
 *   without ending is renamed `run-until-<its last write>-interrupted.log`
 *   first, and said; then the old `scrape-until-…` archives are deleted,
 *   and each of `retired` (leftover folders: `data/scrape/monitor/`), if
 *   present.
 *
 * `runs` (`runs.log`, `runs-log.ts`) gets one block per run, never pruned:
 * when the layer ends (pass, fail, SIGINT or SIGTERM), the run's block,
 * its last line the memory the process holds then (after the run's own
 * layers, Chromium included, have closed, and a forced garbage
 * collection), also logged (so in the run's log, before it is archived);
 * when it starts on a live log left behind, that run's `DID NOT END` block
 * first, also logged. A block that cannot be appended is logged all the
 * same, then the append's failure; it never stops a run.
 *
 * With `References.MinimumLogLevel` at `Debug` (`layer` sets it), so the
 * `Debug` lines reach the file.
 */
export const layer = (
  { dir, runs, secrets = [], retired = [] }: {
    dir: string
    runs: string
    secrets?: ReadonlyArray<string>
    retired?: ReadonlyArray<string>
  }
) =>
  Layer.effect(
    Logger.CurrentLoggers,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const kept = yield* config.logsKept
      const redact = redactor(secrets)
      const text = Logger.map(Logger.formatLogFmt, redact)
      const stdout = Logger.withConsoleLog(text)
      const fromInfo = Logger.make<unknown, void>((options) => {
        if (LogLevel.isGreaterThanOrEqualTo(options.logLevel, "Info")) stdout.log(options)
      })

      const start = yield* Clock.currentTimeMillis
      const target = { file: runs, redact }
      yield* fs.makeDirectory(dir, { recursive: true })
      const live = paths.join(dir, LIVE_LOG)
      const interrupted: Array<{ archived: string; block: ReadonlyArray<string> }> = []
      for (const left of [live, paths.join(dir, OLD_LIVE_LOG)]) {
        if (!(yield* fs.exists(left))) continue
        const info = yield* fs.stat(left)
        const lastWrite = Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() })
        // runs.log never stops a run: a block it cannot append is still
        // logged, then the append's failure
        const block = yield* fs.readFileString(left).pipe(
          Effect.map((text) => RunsLog.didNotEnd({ text, lastWrite })),
          Effect.flatMap((block) =>
            RunsLog.append(target, block).pipe(
              Effect.as(block),
              Effect.catch((e) =>
                Effect.succeed([
                  ...block,
                  `runs.log: could not append the block of a run that did not end: ${e.message}`
                ])
              )
            )
          ),
          Effect.catch((e) =>
            Effect.succeed([`runs.log: could not read the log of a run that did not end: ${e.message}`])
          )
        )
        const archived = paths.join(dir, `run-until-${fileTime(lastWrite)}-interrupted.log`)
        yield* fs.rename(left, archived)
        interrupted.push({ archived, block })
      }
      const old = (yield* fs.readDirectory(dir)).filter((name) => OLD_ARCHIVE.test(name))
      yield* Effect.forEach(old, (name) => fs.remove(paths.join(dir, name), { force: true }), { discard: true })
      yield* Effect.forEach(retired, (path) => fs.remove(path, { recursive: true, force: true }), { discard: true })
      // registered before the file logger, so it runs after the logger's
      // last flush (finalizers run last in, first out)
      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          const archived = paths.join(dir, `run-until-${fileTime(yield* Clock.currentTimeMillis)}.log`)
          yield* fs.rename(live, archived)
          yield* pruneLogs(dir, kept)
          yield* Effect.logInfo(`log: ${archived}`).pipe(
            Effect.provideService(Logger.CurrentLoggers, new Set([fromInfo]))
          )
        }).pipe(Effect.ignore)
      )
      const file = yield* Logger.toFile(text, live)
      const loggers = new Set([fromInfo, file])
      const logged = Effect.provideService(Logger.CurrentLoggers, loggers)
      // registered after the file logger, so it runs before the logger's
      // last flush: the block is in the run's log
      yield* Effect.addFinalizer((exit) =>
        Effect.gen(function*() {
          const end = yield* Clock.currentTimeMillis
          const { lines, level } = yield* RunsLog.ended({ start, end, exit, memory: yield* memoryNow })
          // logged even when the append fails, then the append's failure
          const appended = yield* RunsLog.append(target, lines).pipe(Effect.result)
          for (const line of lines) yield* Effect.logWithLevel(level)(line)
          if (appended._tag === "Failure") {
            yield* Effect.logError(`runs.log: could not append the run's block: ${appended.failure.message}`)
          }
        }).pipe(logged)
      )
      for (const { archived, block } of interrupted) {
        yield* Effect.forEach(block, (line) => Effect.logWarning(line), { discard: true }).pipe(logged)
        yield* Effect.logWarning(`log: archived a run that did not end: ${archived}`).pipe(logged)
      }
      return loggers
    })
  ).pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Debug")))
