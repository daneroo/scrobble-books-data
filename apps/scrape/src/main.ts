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
import { Command, Flag } from "effect/cli"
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

// The top level. A run is the work (scrape, then publish), watched by
// change capture (`changes.log`) and the run record (`runs.log`), in this
// one Bun process (apart from Chromium). The `scraper` entry point:
// `scraper run` does one run now; `scraper cron` one at each fire time;
// `scraper login` signs in (`login.ts`).

/**
 * One run at each fire time of `schedule`, until stopped (SIGTERM,
 * SIGINT). `Schedule.cron` counts from the end of the last run to the next
 * fire time: the first run waits for the first fire time, and a run still
 * going at a fire time skips it. A failed run (a defect included) is
 * recorded, then set aside, so the next fire time still runs.
 */
export const cron = <E, R>(schedule: Cron.Cron, run: Effect.Effect<unknown, E, R>) =>
  Effect.schedule(run.pipe(Effect.ignoreCause, Effect.andThen(logNextRun(schedule))), Schedule.cron(schedule)).pipe(
    // a parsed schedule never fails to parse
    Effect.orDie
  )

/**
 * One run: the work, ended at the run timeout, watched by change capture,
 * then by the run record. It fails as the work failed.
 */
export const oneRun = <R>(setup: Setup<R>) =>
  work(setup).pipe(
    withinRunTimeout,
    captureChanges({ log: setup.paths.changes, before: setup.before }),
    recordRun(setup)
  )

// What the top level is made of.

/** The repository root: the app's data goes in its `data/scrape/` (gitignored). */
const ROOT = `${import.meta.dir}/../../..`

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

/** What a run runs on: the same for a real run and a test. */
export type Setup<R> = {
  readonly flags: Flags
  /** The Goodreads user, from `GOODREADS_USER`; `""` if unset. */
  readonly user: string
  /** What the work runs on, built inside it: each run builds its own. */
  readonly layer: Layer.Layer<RequestPolicy | Outputs | Publisher, ScrapeError | Config.ConfigError, R>
  /** Change capture's "before". */
  readonly before: Effect.Effect<Before, BeforeFailed>
  readonly paths: Paths
}

/**
 * The options of `scraper run` and `scraper cron`. `-c` and `--rate` are optional: given, each
 * overrides its environment variable (`withFlags`); left out, the
 * environment's value is used, else the default (`config.ts`).
 */
export const flags = {
  publish: Flag.Boolean("publish").pipe(
    Flag.withDescription(
      "After a passing scrape, upload data/scrape/goodreads.json to S3 (the key in secrets/S3.env), changed or not. A failed run uploads nothing; a failed upload fails the run."
    ),
    Flag.withDefault(false)
  ),
  concurrency: Flag.Int("concurrency").pipe(
    Flag.withAlias("c"),
    Flag.withDescription(
      `Requests in flight at most; 1 is strictly sequential. Overrides SCRAPE_CONCURRENCY; default ${config.DEFAULT_CONCURRENCY}.`
    ),
    Flag.optional
  ),
  rate: Flag.String("rate").pipe(
    Flag.withDescription(
      `The maximum number of requests started per second (e.g. 2, or 0.5 for one every 2 s), or "none" for no cap. Overrides SCRAPE_RATE; default ${config.DEFAULT_RATE}.`
    ),
    Flag.optional
  )
}

export type Flags = {
  readonly publish: boolean
  /** `-c`, if given. */
  readonly concurrency: Option.Option<number>
  /** `--rate`, if given. */
  readonly rate: Option.Option<string>
}

/**
 * What a real run runs on: Goodreads, signed in with the saved session
 * (read when built: signed out, the run fails before any request), its
 * rejected pages kept in `PATHS.rejected`; the request policy with `-c` and
 * `--rate` over the other settings (`config.ts`, from the environment);
 * `goodreads.json` at `output`; with `--publish`, the S3 upload.
 */
export const live = (flags: Flags, output = PATHS.output) => {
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

/** The settings `-c` and `--rate` stand for, only those given. */
const flagSettings = (flags: Pick<Flags, "concurrency" | "rate">) =>
  ConfigProvider.fromUnknown({
    ...Option.match(flags.concurrency, { onNone: () => ({}), onSome: (c) => ({ SCRAPE_CONCURRENCY: String(c) }) }),
    ...Option.match(flags.rate, { onNone: () => ({}), onSome: (rate) => ({ SCRAPE_RATE: rate }) })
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
 * The work of a run: its settings, logged, then `scrape` for `user` on
 * `layer`, then, with `--publish`, the upload; the records written. It
 * fails on any failure: no `GOODREADS_USER`, the config, the session, the
 * scrape, or the upload (after the passing scrape: `goodreads.json` stays
 * written). Its layers are built inside it and closed when it ends,
 * Chromium included, so a failure to build them is the run's.
 */
const work = Effect.fn("work")(function*<R>({ flags, user, layer, paths }: Setup<R>) {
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

/** A bad setting fails the run as `bad-config`, before any request. */
const badConfig = (e: Config.ConfigError) =>
  Effect.fail(new ScrapeError({ step: "setup", mode: "bad-config", detail: `${e.message}; see --help` }))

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

/** `2026-11-16T16:04:00Z`: a time to the second. */
const stamp = (millis: number) => new Date(millis).toISOString().replace(/\.\d+Z$/, "Z")

/** The fire time `Schedule.cron` waits for next, from now: never now itself. */
const nextFireTime = (schedule: Cron.Cron) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const next = Cron.next(schedule, now).getTime()
    return stamp(next === now ? Cron.next(schedule, next).getTime() : next)
  })

/** `cron: next run 2026-11-16T16:04:00Z`. */
const logNextRun = (schedule: Cron.Cron) =>
  nextFireTime(schedule).pipe(Effect.flatMap((next) => Effect.logInfo(`cron: next run ${next}`)))

/** The user, from `GOODREADS_USER` (`secrets/GOODREADS.env`); `""` if unset. */
const goodreadsUser = Config.String("GOODREADS_USER").pipe(Config.withDefault(""))

/** A real run's setup: the live layers, the S3 "before", the paths in `data/scrape/`. */
const liveSetup = (flags: Flags) =>
  Effect.gen(function*() {
    return { flags, user: yield* goodreadsUser, layer: live(flags), before: beforeSource, paths: PATHS }
  })

/** What a run does and writes, for both commands' `--help`. */
const RUN_HELP =
  `A run uses the saved Goodreads session, secrets/session/auth.json, read in a fresh headless Chromium and never written (it never signs in; signed out or missing: run just login, on the host), fetches every list page, checks that every book is there exactly once, then every book's review page (its shelf must equal the list's) and book page, and writes data/scrape/goodreads.json (not the repo's, which is the mirror's), checked by CUE first; with --publish, it uploads it. Any failure is named and fails the run; one before that write leaves that file as it was, while a failed upload, after it, keeps the new one. A run not ended within SCRAPE_RUN_TIMEOUT (default 55m) is stopped and fails.

A WAF challenge or throttling pauses every request for 80 s, or until the time any Retry-After asks if later (no request starts before it, during a pause or after), checks the session, then goes on from memory, as long as the pause ends before the run's timeout.

Change capture: when the run starts, the public S3 object (a plain anonymous GET of the object the mirror reads, at most 30 s; a failure never stops the run) is the "before". When the run ends, one block is appended to data/scrape/changes.log (kept forever, never pruned): what changed from the before to the records the run wrote, or "no changes"; "no before: <why>"; "run failed (<why>): nothing published"; or "run stopped: nothing published". A changes block: a header (time, the before's source and Last-Modified, book counts), WARN: lines first (more than 10 books added or removed, or one field changed on more than 50 books; also logged as warnings, never stopping anything), + added and ~ changed (each changed field on its own line, old → new; a list, an object or a string over 80 characters only as its length) in the new order, then - removed, titles cut at 30 characters, then "order: N moved" for books that moved relative to the others, with their old and new positions.

The run record: stdout shows each stage's progress at most every 10 s, retries, timeouts, pauses and failures; data/scrape/logs/ gets one log per run with every line (each attempt's included), run.log while it runs, then run-until-<end>.log, the last SCRAPE_LOGS_KEPT (default 100) kept. Every run, passing, failed or stopped (SIGINT, SIGTERM), ends with its block, appended to data/scrape/runs.log (kept forever, never pruned) and logged: start and end (UTC), PASS, FAIL or STOPPED, time taken, books written, published, not published or upload failed (its reason); attempts by outcome; requests ok on the first try, retried then ok, or out of attempts; pauses by cause, the time paused, and Retry-After holds with the time held; the session's first read (first try or after retries) and its checks after pauses, ok or failed; each stage's latency (p50, p95, max); a failure's message, and the rejected page kept for it, if any; last, the memory the process holds after the run (rss and heap, after Chromium closed and a forced garbage collection). A run that finds the log of one that did not end first appends a DID NOT END block for it: its start, last write and last log line. A rejected page (a 200 that is not a usable page: unknown, signed out, or a WAF challenge) has its body kept in data/scrape/rejected/, across runs, the last SCRAPE_REJECTED_KEPT (default 100); the log names each.

GOODREADS_USER is read from secrets/GOODREADS.env, the S3 key from secrets/S3.env; every other number from the environment (src/config.ts); -c or --rate, when given, over SCRAPE_CONCURRENCY or SCRAPE_RATE.`

const runCommand = Command.make("run", flags, (flags) => Effect.flatMap(liveSetup(flags), oneRun)).pipe(
  Command.withDescription(`One run, now; exits 1 if it fails. ${RUN_HELP}`),
  Command.withShortDescription("One run, now: scrape, then with --publish upload")
)

/** The cron's own lines, between runs, in logfmt to stdout, as the runs' own. */
const logger = Logger.layer([Logger.consoleLogFmt])

const cronCommand = Command.make("cron", flags, (flags) =>
  Effect.gen(function*() {
    // a bad schedule or run timeout fails the cron at once, before any run
    const schedule = yield* config.schedule
    const timeout = yield* config.runTimeout
    yield* Effect.logInfo(
      `cron: schedule ${Cron.format(schedule)} (UTC), run timeout ${
        Duration.format(timeout)
      }; next run ${yield* nextFireTime(
        schedule
      )}`
    )
    return yield* cron(schedule, oneRun(yield* liveSetup(flags)))
  }).pipe(
    Effect.catchTag("ConfigError", (e) =>
      Effect.gen(function*() {
        yield* Effect.logError(`cron: ${e.message}; see --help`)
        return yield* Effect.fail(e)
      }))
  )).pipe(
    Command.provide(logger),
    Command.withDescription(
      `A run at each fire time of SCRAPE_SCHEDULE (default 4 */2 * * *, minute 4 of every second hour), in UTC, in this one process, until SIGTERM or SIGINT. No run at start: the first waits for the first fire time. A run still going at a fire time skips it: the next run is at the first fire time after it ends. A failed run is recorded, and the next fire time still runs. SIGTERM or SIGINT between runs exits at once, writing nothing; during a run, it stops the run (Chromium closes, STOPPED in runs.log, "run stopped" in changes.log), then exits. Each run is as scraper run's, with the same options: ${RUN_HELP}`
    ),
    Command.withShortDescription("A run at each fire time of SCRAPE_SCHEDULE, until stopped")
  )

/** `scraper`: the one entry point, `run`, `cron` and `login`; each `--help` runs nothing. */
export const command = Command.make("scraper").pipe(
  Command.withDescription("The scraper. Each subcommand's --help says what it does, and runs nothing."),
  Command.withSubcommands([runCommand, cronCommand, login.command().pipe(Command.provide(Chromium.playwright))])
)

if (import.meta.main) {
  command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(BunServices.layer),
    // a run logs its own failure, to stdout and its log file; login prints its own
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
