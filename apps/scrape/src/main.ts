import { BunRuntime, BunServices } from "@effect/platform-bun"
import {
  Clock,
  Config,
  ConfigProvider,
  Cron,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Metric,
  Option,
  Schedule
} from "effect"
import { CliConfig, Command, Flag, GlobalFlag } from "effect/cli"
import { Chromium } from "./browser.ts"
import { type Before, type BeforeFailed, beforeSource, captureChanges } from "./change-capture/capture.ts"
import * as config from "./config.ts"
import { ScrapeError } from "./errors.ts"
import * as login from "./login.ts"
import { failures, increment, publishes, runEnds } from "./monitoring.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { Publisher } from "./publisher.ts"
import { RejectedPages } from "./rejected-pages.ts"
import { RequestPolicy } from "./request-policy.ts"
import * as RunLog from "./run-log.ts"
import { scrape } from "./scrape.ts"
import { Session } from "./session.ts"

/** Build the command once, after the flags are defined. */
function scraperCommand() {
  return Command.make("scraper").pipe(
    Command.withDescription("The Goodreads scraper"),
    Command.withSubcommands([
      runCommand(),
      cronCommand(),
      login.command().pipe(Command.provide(Chromium.playwright))
    ])
  )
}

function runCommand() {
  return Command.make("run", flags, (flags) => Effect.flatMap(liveSetup(flags), oneRun)).pipe(
    Command.withDescription("Scrape once, now; --publish uploads to S3")
  )
}

function cronCommand() {
  return Command.make("cron", flags, startCron).pipe(
    Command.provide(cronLogger),
    Command.withDescription("Run on SCRAPE_SCHEDULE (default 4 */2 * * *) until stopped")
  )
}

function startCron(flags: Flags) {
  return Effect.gen(function*() {
    // Validate both settings before waiting for the first fire time.
    const schedule = yield* config.schedule
    const timeout = yield* config.runTimeout
    const next = yield* nextFireTime(schedule)
    yield* Effect.logInfo(
      `cron: schedule ${Cron.format(schedule)} (UTC), run timeout ${Duration.format(timeout)}; next run ${next}`
    )
    const setup = yield* liveSetup(flags)
    return yield* cron(schedule, oneRun(setup))
  }).pipe(
    Effect.catchTag("ConfigError", (e) =>
      Effect.gen(function*() {
        yield* Effect.logError(`cron: ${e.message}; see --help`)
        return yield* Effect.fail(e)
      }))
  )
}

/** Change capture and the run record finish even if the scrape or upload times out. */
export function oneRun<R>(setup: Setup<R>) {
  return scrapeAndPublish(setup).pipe(
    withinRunTimeout,
    captureChanges({ log: setup.paths.changes, before: setup.before }),
    recordRun(setup)
  )
}

/**
 * Each run builds and releases its own layers, including Chromium.
 * A failed upload fails the run and leaves the new goodreads.json in place.
 * Keep the "work" span name for existing traces and failure diagnostics.
 */
const scrapeAndPublish = Effect.fn("work")(function*<R>({ flags, user, layer, paths }: Setup<R>) {
  const yesNo = (value: boolean) => (value ? "yes" : "no")
  yield* Effect.logInfo(
    `run: ${yield* inEffect(flags)}, --publish ${yesNo(flags.publish)}; goodreads.json: ${paths.output}`
  )
  if (user === "") {
    return yield* new ScrapeError({
      step: "setup",
      mode: "missing-credentials",
      detail: "unset: GOODREADS_USER (secrets/GOODREADS.env)"
    })
  }
  return yield* Effect.gen(function*() {
    const { goodreads } = yield* scrape(user)
    if (flags.publish) {
      const publisher = yield* Publisher
      const where = yield* publisher.publish(paths.output).pipe(
        Effect.tapError((e) => increment(publishes, { outcome: "upload failed", reason: e.detail }))
      )
      yield* increment(publishes, { outcome: "published" })
      yield* Effect.logInfo(`published to ${where}`)
    } else yield* increment(publishes, { outcome: "not published" })
    return goodreads
  }).pipe(
    // the run's own layers, in a memo map of their own: nothing is kept
    // from one run to the next
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
    Effect.provide(layer, { local: true }),
    Effect.catchTag(
      "ConfigError",
      badConfig
    )
  )
})

/**
 * One run at each fire time of `schedule`, until stopped (SIGTERM,
 * SIGINT). `Schedule.cron` counts from the end of the last run to the next
 * fire time: the first run waits for the first fire time, and a run still
 * going at a fire time skips it. A failed run (a defect included) is
 * recorded, then set aside, so the next fire time still runs.
 */
export function cron<E, R>(schedule: Cron.Cron, run: Effect.Effect<unknown, E, R>) {
  return Effect.schedule(run.pipe(Effect.ignoreCause, Effect.andThen(logNextRun(schedule))), Schedule.cron(schedule))
    .pipe(
      // a parsed schedule never fails to parse
      Effect.orDie
    )
}

/**
 * `run`, failed as a run `timeout` if it has not ended within
 * `SCRAPE_RUN_TIMEOUT` (`config.runTimeout`): it is interrupted first, so
 * Chromium closes.
 */
const withinRunTimeout = <A, R>(run: Effect.Effect<A, ScrapeError, R>) =>
  config.runTimeout.pipe(
    Effect.catchTag("ConfigError", badConfig),
    Effect.flatMap((timeout) =>
      Effect.timeoutOrElse(run, {
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new ScrapeError({
              step: "run",
              mode: "timeout",
              detail: `not ended within ${Duration.format(timeout)} (SCRAPE_RUN_TIMEOUT)`
            })
          )
      })
    )
  )

/** A bad setting fails the run as `bad-config`, before any request. */
const badConfig = (e: Config.ConfigError) =>
  Effect.fail(new ScrapeError({ step: "setup", mode: "bad-config", detail: `${e.message}; see --help` }))

/**
 * The run record around `run`, for each run its own: a fresh metric
 * registry (so counts never add up from one run to the next), its loggers,
 * log file and `runs.log` block (`RunLog.layer`), and how it ended (PASS,
 * FAIL with its failure, STOPPED), recorded in the metrics the block reads.
 */
const recordRun = ({ paths, user }: { paths: Paths; user: string }) => <A, R>(run: Effect.Effect<A, ScrapeError, R>) =>
  Effect.suspend(() =>
    run.pipe(
      Effect.onExit(recordEnd),
      Effect.withLogSpan("run"),
      // each run's own loggers and block: built when the run starts, closed
      // when it ends
      // oxlint-disable-next-line effecttsgo/strict-effect-provide
      Effect.provide(
        RunLog.layer({ dir: paths.logs, runs: paths.runs, secrets: [user] })
      ),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )
  )

/** How a run ended, to the metrics: PASS, FAIL with its failure, or STOPPED; a defect, as the block's exit says it. */
const recordEnd = <A>(exit: Exit.Exit<A, ScrapeError>) => {
  if (Exit.isSuccess(exit)) return Metric.update(runEnds, "PASS")
  if (Exit.hasInterrupts(exit)) {
    return Effect.logWarning("interrupted (SIGINT or SIGTERM)").pipe(Effect.andThen(Metric.update(runEnds, "STOPPED")))
  }
  const failure = Exit.findErrorOption(exit)
  if (Option.isNone(failure)) return Effect.void
  const { mode, url, message } = failure.value
  return Metric.update(Metric.withAttributes(failures, { mode, ...(url === undefined ? {} : { url }) }), message).pipe(
    Effect.andThen(Metric.update(runEnds, "FAIL"))
  )
}

/** `cron: next run 2026-11-16T16:04:00Z`. */
const logNextRun = (schedule: Cron.Cron) =>
  nextFireTime(schedule).pipe(Effect.flatMap((next) => Effect.logInfo(`cron: next run ${next}`)))

/** The fire time `Schedule.cron` waits for next, from now: never now itself. */
const nextFireTime = (schedule: Cron.Cron) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const next = Cron.next(schedule, now).getTime()
    return stamp(next === now ? Cron.next(schedule, next).getTime() : next)
  })

/** `2026-11-16T16:04:00Z`: a time to the second. */
const stamp = (millis: number) => new Date(millis).toISOString().replace(/\.\d+Z$/, "Z")

/** The cron's own lines, between runs, in logfmt to stdout, as the runs' own. */
const cronLogger = Logger.layer([Logger.consoleLogFmt])

/** A real run's setup: the live layers, the S3 "before", the paths in `data/scrape/`. */
const liveSetup = (flags: Flags) =>
  Effect.gen(function*() {
    return { flags, user: yield* goodreadsUser, layer: live(flags), before: beforeSource, paths: PATHS }
  })

/** The user, from `GOODREADS_USER` (`secrets/GOODREADS.env`); `""` if unset. */
const goodreadsUser = Config.String("GOODREADS_USER").pipe(Config.withDefault(""))

/**
 * What a real run runs on: Goodreads, signed in with the saved session
 * (read when built: signed out, the run fails before any request), its
 * rejected pages kept in `PATHS.rejected`; the request policy with `-c` and
 * `--rate` over the other settings (`config.ts`, from the environment);
 * `goodreads.json` at `output`; with `--publish`, the S3 upload.
 */
export function live(flags: Flags, output = PATHS.output) {
  const pages = PageSource.live.pipe(Layer.provide(RejectedPages.layer(PATHS.rejected)))
  return withPublisher(
    flags.publish,
    Layer.mergeAll(
      RequestPolicy.layer.pipe(Layer.provide(pages), Layer.provide(Session.saved)),
      Outputs.layer({ path: output })
    )
  ).pipe(Layer.provide(withFlags(flags)))
}

/**
 * `layer` and the upload: with `--publish`, the S3 upload, built before
 * `layer` (`provideMerge`; `mergeAll` builds side by side), so a missing S3
 * variable fails the run before the session is read or any request; without,
 * none.
 */
export const withPublisher = <A, E, R>(publish: boolean, layer: Layer.Layer<A, E, R>) =>
  publish ? layer.pipe(Layer.provideMerge(Publisher.s3())) : Layer.merge(layer, Publisher.none)

/**
 * `-c 3 --rate 6`: the concurrency and rate in effect, as `withFlags` makes
 * them over the current config; a bad value is said, and fails the run
 * when its request policy is built.
 */
const inEffect = (flags: Pick<Flags, "concurrency" | "rate">) =>
  Effect.gen(function*() {
    const provider = ConfigProvider.orElse(flagSettings(flags), yield* ConfigProvider.ConfigProvider)
    return yield* Config.all({ concurrency: config.concurrency, rate: config.rate }).parse(provider).pipe(
      Effect.map(({ concurrency, rate }) => `-c ${concurrency} --rate ${rate}`),
      Effect.orElseSucceed(() => "-c or --rate: a bad value")
    )
  })

/**
 * The config, each of `-c` and `--rate` given over `SCRAPE_CONCURRENCY` and
 * `SCRAPE_RATE`; a flag left out leaves its variable, else its default, in
 * effect; every other setting as it was (by default, the environment). A
 * bad `--rate` fails the run as a `ConfigError` when its request policy is
 * built, before any request.
 */
export const withFlags = (flags: Pick<Flags, "concurrency" | "rate">) =>
  ConfigProvider.layerAdd(flagSettings(flags), { asPrimary: true })

/** The settings `-c` and `--rate` stand for, only those given. */
const flagSettings = (flags: Pick<Flags, "concurrency" | "rate">) =>
  ConfigProvider.fromUnknown({
    ...Option.match(flags.concurrency, { onNone: () => ({}), onSome: (c) => ({ SCRAPE_CONCURRENCY: String(c) }) }),
    ...Option.match(flags.rate, { onNone: () => ({}), onSome: (rate) => ({ SCRAPE_RATE: rate }) })
  })

/** Inputs to oneRun for both live runs and tests. */
export type Setup<R> = {
  readonly flags: Flags
  /** The Goodreads user, from `GOODREADS_USER`; `""` if unset. */
  readonly user: string
  /** Each run builds its own services from this layer. */
  readonly layer: Layer.Layer<RequestPolicy | Outputs | Publisher, ScrapeError | Config.ConfigError, R>
  /** Change capture's "before". */
  readonly before: Effect.Effect<Before, BeforeFailed>
  readonly paths: Paths
}

export type Flags = {
  readonly publish: boolean
  /** `-c`, if given. */
  readonly concurrency: Option.Option<number>
  /** `--rate`, if given. */
  readonly rate: Option.Option<string>
}

/** Where a run reads and writes. */
export type Paths = {
  /** `goodreads.json`, written only by a passing scrape (CUE first). */
  readonly output: string
  /** One log per run. */
  readonly logs: string
  /** One block per run: the run record (`runs-log.ts`). */
  readonly runs: string
  /** One block per run: change capture (`change-capture/`). */
  readonly changes: string
}

/** The repository root: the app's data goes in its `data/scrape/` (gitignored). */
const ROOT = `${import.meta.dir}/../../..`

/**
 * Where a real run reads and writes, all in `data/scrape/`: never the
 * repo's `goodreads.json`, which is the mirror's.
 */
export const PATHS = {
  output: `${ROOT}/data/scrape/goodreads.json`,
  /** The last `SCRAPE_LOGS_KEPT` (default 100) kept. */
  logs: `${ROOT}/data/scrape/logs`,
  /** Appended, never pruned. */
  runs: `${ROOT}/data/scrape/runs.log`,
  /** Appended, never pruned. */
  changes: `${ROOT}/data/scrape/changes.log`,
  /** Rejected pages' bodies, kept across runs: the last `SCRAPE_REJECTED_KEPT` (default 100). */
  rejected: `${ROOT}/data/scrape/rejected`
}

/**
 * The options of `scraper run` and `scraper cron`. `-c` and `--rate` are optional: given, each
 * overrides its environment variable (`withFlags`); left out, the
 * environment's value is used, else the default (`config.ts`).
 */
export const flags = {
  publish: Flag.Boolean("publish").pipe(
    Flag.withDescription("Upload goodreads.json to S3 after a passing run"),
    Flag.withDefault(false)
  ),
  concurrency: Flag.Int("concurrency").pipe(
    Flag.withAlias("c"),
    Flag.withDescription(`Requests in flight at most (default ${config.DEFAULT_CONCURRENCY}, SCRAPE_CONCURRENCY)`),
    Flag.optional
  ),
  rate: Flag.String("rate").pipe(
    Flag.withDescription(`Requests started per second, or "none" (default ${config.DEFAULT_RATE}, SCRAPE_RATE)`),
    Flag.optional
  )
}

export const command = scraperCommand()

/** Both entry points' global flags: --help, --version and --log-level; no --wizard, whose prompts can start a command. */
export const globalFlags = CliConfig.make({ builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.LogLevel] })

if (import.meta.main) {
  command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provideService(CliConfig.CliConfig, globalFlags),
    Effect.provide(BunServices.layer),
    // a run logs its own failure, to stdout and its log file; login prints its own
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
