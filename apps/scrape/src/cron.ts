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
 * `bun run cron`: at each fire time of `config.schedule` (by default minute
 * 4 of every second hour, UTC), never at start, a run of three steps, each a
 * child process: `bun run monitor before`, then `bun run scrape` with the
 * cron's options, then `bun run monitor diff <the scrape's exit code>`, only
 * if the scrape ended on its own. A fire time that comes during a run is
 * postponed or stops that run (`config.overrun`), and is logged either way:
 * Effect's own `Schedule.cron` would skip it silently. SIGTERM or SIGINT
 * (`BunRuntime.runMain`) stops the running child, waits for it to end, then
 * ends the cron.
 *
 * Scrape and monitor as separate Bun processes is today's shape, open to
 * change (`thoughts/ARCHITECTURE.html`, axis A).
 */

/** The children a run starts: the scrape, and the monitor (`src/monitor/`) before and after it. */
export type Child = "scrape" | "monitor"

/** How a child is started: its command (args are added), its directory, and how long SIGTERM is given before SIGKILL (never, if unset). */
export type Launch = {
  readonly command: readonly [string, ...Array<string>]
  readonly cwd: string
  readonly forceKillAfter?: Duration.Input
}

/** A monitor step still going after this is stopped, and the run goes on: it never holds up the scrape or the next fire time. */
export const MONITOR_LIMIT = Duration.seconds(60)

/** A monitor step stopped at its limit and still going this long after SIGTERM gets SIGKILL. */
export const MONITOR_KILL_AFTER = Duration.seconds(10)

/**
 * `bun run scrape` and `bun run monitor`, in `apps/scrape/`. A scrape given
 * SIGTERM is waited for however long it takes (it closes its browser and
 * writes its `runs.log` block); a monitor step, past its limit, gets 10 s.
 */
export const CHILDREN: Record<Child, Launch> = {
  scrape: { command: ["bun", "run", "scrape"], cwd: `${import.meta.dir}/..` },
  monitor: { command: ["bun", "run", "monitor"], cwd: `${import.meta.dir}/..`, forceKillAfter: MONITOR_KILL_AFTER }
}

/**
 * The cron's child-process runner: runs `child`'s command with `args`
 * added, until it exits; its exit code. Its output goes straight to the
 * cron's (stdout, stderr); its `stdin` is closed.
 *
 * Interrupted, it sends SIGTERM to the child's process group (the child
 * and what it started: `bun run` starts the scraper, which may start a
 * browser) and waits for the child to exit: the spawner's scoped release
 * (`ChildProcessSpawner.exitCode`, `@effect/platform-bun`), with SIGKILL
 * after the child's `forceKillAfter`, if set.
 */
export class ChildRun extends Context.Service<ChildRun, {
  readonly run: (child: Child, args: ReadonlyArray<string>) => Effect.Effect<number, PlatformError>
}>()("scrape/ChildRun") {
  static readonly layer = (children: Record<Child, Launch>) =>
    Layer.effect(
      ChildRun,
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        return ChildRun.of({
          run: (child, args) => {
            const { command: [file, ...rest], cwd, forceKillAfter } = children[child]
            return spawner.exitCode(
              ChildProcess.make(file, [...rest, ...args], {
                cwd,
                stdin: "ignore",
                stdout: "inherit",
                stderr: "inherit",
                ...(forceKillAfter === undefined ? {} : { forceKillAfter })
              })
            )
          }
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
 * starts a run (`monitor before`, the scrape with `args`, `monitor diff`),
 * unless a run is still going, whatever its step: then, by `overrun`, the
 * fire time is skipped (`postpone`), or the running run is stopped and the
 * new one starts (`stop`). It logs its schedule and next run at start, each
 * step's start and end (exit code, time taken), each run's end or stop,
 * each fire time during a run, and its own stop.
 *
 * The running run is the one fiber of a `FiberHandle` in the cron's scope:
 * interrupting the cron (SIGTERM, via `BunRuntime.runMain`) closes the
 * scope, which interrupts the run (SIGTERM to its child, waited for), then
 * logs "stopped". A stopped run gets no `diff`: the next run's covers its
 * changes.
 */
export const cron = Effect.fn("cron")(function*(args: ReadonlyArray<string>) {
  const { schedule, overrun } = yield* config.cronSettings
  const runner = yield* ChildRun
  const command = [...CHILDREN.scrape.command, ...args].join(" ")
  const next = Effect.map(Clock.currentTimeMillis, (now) => `next run ${stamp(Cron.next(schedule, now).getTime())}`)
  const elapsed = (start: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => Duration.format(Duration.millis(now - start)))

  yield* Effect.logInfo(
    `cron: schedule ${
      Cron.format(schedule)
    } (UTC), overrun ${overrun}; each run: bun run monitor before, ${command}, bun run monitor diff <its exit code>; ${yield* next}`
  )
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
   * One step of a run, `name` in the cron's lines: `child` with `stepArgs`,
   * stopped after `limit` if given. Logs its start, then its end (exit
   * code, time taken), its failure (to start, or any defect), or its stop
   * at the limit. Its exit code, if it ended on its own; it fails only when
   * interrupted.
   */
  const step = (name: string, child: Child, stepArgs: ReadonlyArray<string>, limit?: Duration.Duration) =>
    Effect.gen(function*() {
      const start = yield* Clock.currentTimeMillis
      yield* Effect.logInfo(child === "scrape" ? `cron: ${name} started: ${command}` : `cron: ${name} started`)
      const run = runner.run(child, stepArgs)
      return yield* (limit === undefined ? Effect.asSome(run) : Effect.timeoutOption(run, limit)).pipe(
        Effect.matchCauseEffect({
          onSuccess: (code) =>
            Effect.gen(function*() {
              const took = yield* elapsed(start)
              if (Option.isNone(code)) {
                yield* Effect.logWarning(`cron: ${name} stopped at its limit: still going after ${took} (SIGTERM)`)
              } else {
                const ended = `cron: ${name} ended: exit ${code.value} after ${took}`
                yield* code.value === 0 ? Effect.logInfo(ended) : Effect.logWarning(ended)
              }
              return code
            }),
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.gen(function*() {
              yield* Effect.logError(`cron: ${name} failed after ${yield* elapsed(start)}: ${Cause.pretty(cause)}`)
              return Option.none<number>()
            })
        })
      )
    })

  /**
   * One run: `monitor before`, the scrape, then `monitor diff` with the
   * scrape's exit code if it gave one. A monitor step's failure, exit code
   * or stop at its limit never stops the run. Logs the run's end, or its
   * stop (overrun, SIGTERM) and the step it was in. It never fails: the
   * cron goes on to the next fire time.
   */
  const runOnce = Effect.gen(function*() {
    const start = yield* Clock.currentTimeMillis
    yield* Ref.set(started, start)
    /** The step going, for the stop's line. */
    let during = "monitor before"
    yield* Effect.gen(function*() {
      yield* step("monitor before", "monitor", ["before"], MONITOR_LIMIT)
      during = "scrape"
      const code = yield* step("scrape", "scrape", args)
      if (Option.isNone(code)) {
        yield* Effect.logWarning(
          `cron: run ended after ${yield* elapsed(start)}, no diff: the scrape gave no exit code; ${yield* next}`
        )
        return
      }
      during = "monitor diff"
      yield* step(`monitor diff ${code.value}`, "monitor", ["diff", String(code.value)], MONITOR_LIMIT)
      yield* Effect.logInfo(`cron: run ended after ${yield* elapsed(start)}; ${yield* next}`)
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function*() {
          yield* Effect.logWarning(
            `cron: run stopped after ${yield* elapsed(start)}, during ${during}${
              during === "monitor diff" ? "" : ": no diff"
            }`
          )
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
    Command.provide(Layer.mergeAll(logger, ChildRun.layer(CHILDREN))),
    Command.withDescription(
      `A run at each fire time of SCRAPE_SCHEDULE (default 4 */2 * * *, minute 4 of every second hour), in UTC. No run at start. Each run has three steps, each a child process: bun run monitor before, then bun run scrape, then bun run monitor diff with the scrape's exit code, only if the scrape ended on its own (pass or fail); see bun run monitor --help. A monitor step still going after ${
        Duration.toSeconds(MONITOR_LIMIT)
      } s gets SIGTERM (SIGKILL ${
        Duration.toSeconds(MONITOR_KILL_AFTER)
      } s later); its failure or stop is logged and the run goes on: it never stops the scrape. A fire time while a run is still going, in any step, is logged, and SCRAPE_OVERRUN says what is done: postpone (the default: the fire time is skipped, the next run is at the first fire time after the run ends) or stop (the run gets SIGTERM, is waited for, then a new run starts). A run stopped (by overrun stop, or SIGTERM to the cron) gets no diff: the next run's covers its changes. Logs a line when each step starts and ends (exit code, time taken), and when a run ends or is stopped; the children's own output passes through. SIGTERM or SIGINT sends SIGTERM to the running child, waits for it to end, and exits. The options are bun run scrape's, passed on only when given (so SCRAPE_CONCURRENCY and SCRAPE_RATE reach the scrape when -c or --rate is left out); see bun run scrape --help.`
    )
  )

if (import.meta.main) {
  command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(BunServices.layer),
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
