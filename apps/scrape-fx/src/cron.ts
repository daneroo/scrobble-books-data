import { BunRuntime, BunServices } from "@effect/platform-bun"
import {
  Cause,
  Clock,
  Context,
  Cron,
  Duration,
  Effect,
  FiberHandle,
  Layer,
  Logger,
  Option,
  Ref,
  Schedule
} from "effect"
import { Command } from "effect/cli"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as config from "./config.ts"
import { type Flags, flags, withFlags } from "./main.ts"

/**
 * `bun run cron`: runs `bun run scrape`, with the same options, as a child
 * process at each fire time of `config.schedule` (by default minute 4 of
 * every second hour, UTC), never at start. A fire time that comes during a
 * run is postponed or stops that run (`config.overrun`), and is logged
 * either way: Effect's own `Schedule.cron` would skip it silently. SIGTERM
 * or SIGINT (`BunRuntime.runMain`) stops the running child, waits for it to
 * end, then ends the cron.
 */

/** `bun run scrape`, the child each run starts, in `scrape-fx/`. */
export const SCRAPE = { command: ["bun", "run", "scrape"], cwd: `${import.meta.dir}/..` } as const

/**
 * The cron's child-process runner: runs `command` with `args` added, until
 * it exits; its exit code. Its output goes straight to the cron's (stdout,
 * stderr); its `stdin` is closed.
 *
 * Interrupted, it sends SIGTERM to the child's process group (the child
 * and what it started: `bun run` starts the scraper, which may start a
 * browser) and waits for the child to exit: the spawner's scoped release
 * (`ChildProcessSpawner.exitCode`, `@effect/platform-bun`).
 */
export class ChildRun extends Context.Service<ChildRun, {
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<number, PlatformError>
}>()("scrape-fx/ChildRun") {
  static readonly layer = ({ command, cwd }: { command: readonly [string, ...Array<string>]; cwd: string }) =>
    Layer.effect(
      ChildRun,
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const [file, ...rest] = command
        return ChildRun.of({
          run: (args) =>
            spawner.exitCode(
              ChildProcess.make(file, [...rest, ...args], {
                cwd,
                stdin: "ignore",
                stdout: "inherit",
                stderr: "inherit"
              })
            )
        })
      })
    )
}

/**
 * `bun run scrape`'s options for `flags`: only those the cron was given, so
 * a `-c` or `--rate` left out stays out and the child reads
 * `SCRAPE_CONCURRENCY` or `SCRAPE_RATE` (it inherits the cron's
 * environment), else the default.
 */
export const scrapeArgs = (flags: Flags): Array<string> => [
  ...(flags.publish ? ["--publish"] : []),
  ...(flags.savePages ? ["--save-pages"] : []),
  ...Option.match(flags.concurrency, { onNone: () => [], onSome: (c) => ["--concurrency", String(c)] }),
  ...Option.match(flags.rate, { onNone: () => [], onSome: (rate) => ["--rate", rate] })
]

/** `2026-11-16T16:04:00Z`: a time to the second. */
const stamp = (millis: number) => new Date(millis).toISOString().replace(/\.\d+Z$/, "Z")

/**
 * The cron, until interrupted: reads `config.cronSettings` (a bad value
 * fails it at once, before any run), then at each fire time of `schedule`
 * starts `ChildRun.run(args)`, unless a run is still going: then, by
 * `overrun`, the fire time is skipped (`postpone`), or the running run is
 * stopped and the new one starts (`stop`). It logs its schedule and next
 * run at start, each run's start and end (exit code, time taken), each
 * fire time during a run, and its own stop.
 *
 * The running run is the one fiber of a `FiberHandle` in the cron's scope:
 * interrupting the cron (SIGTERM, via `BunRuntime.runMain`) closes the
 * scope, which interrupts the run (SIGTERM to its child, waited for), then
 * logs "stopped".
 */
export const cron = Effect.fn("cron")(function*(args: ReadonlyArray<string>) {
  const { schedule, overrun } = yield* config.cronSettings
  const child = yield* ChildRun
  const command = [...SCRAPE.command, ...args].join(" ")
  const next = Effect.map(Clock.currentTimeMillis, (now) => `next run ${stamp(Cron.next(schedule, now).getTime())}`)

  yield* Effect.logInfo(`cron: schedule ${Cron.format(schedule)} (UTC), overrun ${overrun}: ${command}; ${yield* next}`)
  // finalizers run last in, first out: "stopped" once the run is
  yield* Effect.addFinalizer(() => Effect.logInfo("cron: stopped"))
  const running = yield* FiberHandle.make<void>()
  /** When the running run started, if one is. */
  const started = yield* Ref.make<number | undefined>(undefined)
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      const since = yield* Ref.get(started)
      if (since !== undefined) yield* Effect.logInfo(`cron: stopping: SIGTERM to the run started ${stamp(since)}`)
    })
  )

  /**
   * One run, logged: its start, then its end with its exit code, its
   * failure (to start, or any defect), or its stop. It never fails: the
   * cron goes on to the next fire time.
   */
  const runOnce = Effect.gen(function*() {
    const start = yield* Clock.currentTimeMillis
    yield* Ref.set(started, start)
    yield* Effect.logInfo(`cron: run started: ${command}`)
    const took = Effect.map(Clock.currentTimeMillis, (now) => Duration.format(Duration.millis(now - start)))
    yield* child.run(args).pipe(
      Effect.matchCauseEffect({
        onSuccess: (code) =>
          Effect.gen(function*() {
            yield* Effect.logInfo(`cron: run ended: exit ${code} after ${yield* took}; ${yield* next}`)
          }),
        onFailure: (cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.gen(function*() {
            yield* Effect.logError(`cron: run failed after ${yield* took}: ${Cause.pretty(cause)}; ${yield* next}`)
          })
      }),
      Effect.onInterrupt(() =>
        Effect.gen(function*() {
          yield* Effect.logWarning(`cron: run stopped after ${yield* took}`)
        })
      ),
      Effect.ensuring(Ref.set(started, undefined))
    )
  })

  /** A fire time: a run, unless one is going; then `overrun` says what to do. */
  const fire = Effect.gen(function*() {
    const since = yield* Ref.get(started)
    if (since === undefined) {
      yield* FiberHandle.run(running, runOnce)
      return
    }
    const at = stamp(yield* Clock.currentTimeMillis)
    if (overrun === "postpone") {
      yield* Effect.logWarning(
        `cron: fire time ${at} skipped (overrun postpone): the run started ${
          stamp(since)
        } is still going; ${yield* next}`
      )
      return
    }
    yield* Effect.logWarning(`cron: fire time ${at} (overrun stop): stopping the run started ${stamp(since)}, SIGTERM`)
    // waits for the run's child to end, so two never run at once
    yield* FiberHandle.clear(running)
    yield* FiberHandle.run(running, runOnce)
  })

  // the fire itself takes no time, so the schedule's next step is the next
  // fire time whatever the run's length: each fire time reaches `fire`
  return yield* Effect.schedule(fire, Schedule.cron(schedule)).pipe(Effect.orDie)
}, Effect.scoped)

/** `cron`'s lines, in logfmt, to stdout: beside the child's own, which go there too. */
const logger = Logger.layer([Logger.consoleLogFmt])

export const command = Command.make("cron", flags, (flags) =>
  cron(scrapeArgs(flags)).pipe(
    Effect.catchTag("ConfigError", (e) =>
      Effect.gen(function*() {
        yield* Effect.logError(`cron: ${e.message}; see --help`)
        return yield* Effect.fail(e)
      })),
    // -c and --rate checked as the child will read them; the cron's entry
    // point, so its config is provided here
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
    Effect.provide(withFlags(flags))
  )).pipe(
    Command.provide(Layer.mergeAll(logger, ChildRun.layer(SCRAPE))),
    Command.withDescription(
      `Runs bun run scrape, with the options given here, as a child process at each fire time of SCRAPE_SCHEDULE (default 4 */2 * * *, minute 4 of every second hour), in UTC. No run at start. A fire time while a run is still going is logged, and SCRAPE_OVERRUN says what is done: postpone (the default: the fire time is skipped, the next run is at the first fire time after the run ends) or stop (the run gets SIGTERM, is waited for, then a new run starts). Logs a line when a run starts, ends (exit code, time taken) or is stopped; the run's own output passes through. SIGTERM or SIGINT sends SIGTERM to the run, waits for it to end, and exits. The options are bun run scrape's, passed on only when given (so SCRAPE_CONCURRENCY and SCRAPE_RATE reach the run when -c or --rate is left out); see bun run scrape --help.`
    )
  )

if (import.meta.main) {
  command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(BunServices.layer),
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
