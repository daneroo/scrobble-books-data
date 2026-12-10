import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, ConfigProvider, Effect, Layer, Metric, Option } from "effect"
import { Command, Flag } from "effect/cli"
import * as config from "./config.ts"
import { ScrapeError } from "./errors.ts"
import { failures, increment, publishes, runEnds } from "./monitoring.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { Publisher } from "./publisher.ts"
import { RejectedPages } from "./rejected-pages.ts"
import { RequestPolicy } from "./request-policy.ts"
import * as RunLog from "./run-log.ts"
import { scrape } from "./scrape.ts"
import { Session } from "./session.ts"

/** The repository root: the new app's data goes in its `data/scrape-fx/` (gitignored). */
const ROOT = `${import.meta.dir}/../../..`

/**
 * Where a real run reads and writes, all in `data/scrape-fx/`: never the
 * repo's `goodreads.json`, which is the mirror's.
 */
export const PATHS = {
  /** `goodreads.json`, written only by a passing run (CUE first). */
  output: `${ROOT}/data/scrape-fx/goodreads.json`,
  /** The pages, with `--save-pages`: beside `output`, as `bun run reference` reads a saved run. */
  pages: `${ROOT}/data/scrape-fx/pages`,
  /** One log per run, the last `SCRAPE_LOGS_KEPT` (default 100) kept. */
  logs: `${ROOT}/data/scrape-fx/logs`,
  /** One block per run (`runs-log.ts`), appended, never pruned. */
  runs: `${ROOT}/data/scrape-fx/runs.log`,
  /** Rejected pages' bodies, kept across runs: the last `SCRAPE_REJECTED_KEPT` (default 100). */
  rejected: `${ROOT}/data/scrape-fx/rejected`
}

/**
 * The options of `bun run scrape`, with the old app's defaults
 * (`old-scraper:apps/scrape/src/cli.ts`). `-c` and `--rate` are optional: given, each
 * overrides its environment variable (`withFlags`); left out, the
 * environment's value is used, else the default (`config.ts`).
 */
export const flags = {
  publish: Flag.Boolean("publish").pipe(
    Flag.withDescription(
      "After a passing run, upload data/scrape-fx/goodreads.json to S3 (the key in secrets/S3.env), changed or not. A failed run uploads nothing; a failed upload fails the run."
    ),
    Flag.withDefault(false)
  ),
  savePages: Flag.Boolean("save-pages").pipe(
    Flag.withDescription(
      "Keep the raw pages in data/scrape-fx/pages/ (emptied first), under the old app's names, so bun run reference data/scrape-fx <out> reads them back."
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
  readonly savePages: boolean
  /** `-c`, if given. */
  readonly concurrency: Option.Option<number>
  /** `--rate`, if given. */
  readonly rate: Option.Option<string>
}

/**
 * What a real run runs on: Goodreads, signed in with the saved session
 * (read when built: signed out, the run fails before any request), its
 * rejected pages kept in `PATHS.rejected`, its pages also saved with
 * `--save-pages`; the request policy with `-c` and
 * `--rate` over the other settings (`config.ts`, from the environment);
 * `goodreads.json` at `output`; with `--publish`, the S3 upload.
 */
export const live = (flags: Flags, output = PATHS.output) => {
  const fetched = PageSource.live.pipe(Layer.provide(RejectedPages.layer(PATHS.rejected)))
  const pages = flags.savePages ? PageSource.saving(PATHS.pages).pipe(Layer.provide(fetched)) : fetched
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
 * variable fails the run before the session is read or any request, as in
 * the old app; without, none.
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
 * One run, logged: the settings, then `scrape` for `user` on `layer`. How
 * it ends goes to the metrics (`PASS`, `FAIL` with its failure, `STOPPED`;
 * the publish: published, not published, or the upload's failure), which
 * the run log layer's `runs.log` block shows. It
 * fails, so the process exits 1, on any failure: no `GOODREADS_USER`, the
 * session, the scrape, or, with `--publish`, the upload (after the passing
 * scrape: `goodreads.json` stays written).
 */
export const run = Effect.fn("run")(function*<R>(
  flags: Flags,
  user: string,
  layer: Layer.Layer<RequestPolicy | Outputs | Publisher, ScrapeError | Config.ConfigError, R>,
  output = PATHS.output
) {
  const yesNo = (value: boolean) => (value ? "yes" : "no")
  yield* Effect.logInfo(
    `scrape-fx: ${yield* inEffect(flags)}, --publish ${yesNo(flags.publish)}, --save-pages ${
      yesNo(flags.savePages)
    }; goodreads.json: ${output}`
  )
  const outcome = yield* Effect.gen(function*() {
    if (user === "") {
      return yield* new ScrapeError({
        step: "setup",
        mode: "missing-credentials",
        detail: "unset: GOODREADS_USER (secrets/GOODREADS.env)"
      })
    }
    return yield* Effect.gen(function*() {
      const result = yield* scrape(user)
      if (flags.publish) {
        const publisher = yield* Publisher
        const where = yield* publisher.publish(output).pipe(
          Effect.tapError((e) => increment(publishes, { outcome: "upload failed", reason: e.detail }))
        )
        yield* increment(publishes, { outcome: "published" })
        yield* Effect.logInfo(`published to ${where}`)
      } else yield* increment(publishes, { outcome: "not published" })
      return result
    }).pipe(
      // the run's entry point: its layers are built here, inside the run,
      // so a failure to build them (the session, the config) is the run's,
      // logged as its FAIL
      // oxlint-disable-next-line effecttsgo/strict-effect-provide
      Effect.provide(layer),
      Effect.catchTag(
        "ConfigError",
        (e) => Effect.fail(new ScrapeError({ step: "setup", mode: "bad-config", detail: `${e.message}; see --help` }))
      )
    )
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.logWarning("interrupted (SIGINT or SIGTERM)").pipe(
        Effect.andThen(Metric.update(runEnds, "STOPPED"))
      )
    ),
    Effect.result
  )
  if (outcome._tag === "Failure") {
    const { mode, url } = outcome.failure
    yield* Metric.update(
      Metric.withAttributes(failures, { mode, ...(url === undefined ? {} : { url }) }),
      outcome.failure.message
    )
    yield* Metric.update(runEnds, "FAIL")
    return yield* outcome.failure
  }
  yield* Metric.update(runEnds, "PASS")
  return outcome.success
}, Effect.withLogSpan("run"))

/** The user, from `GOODREADS_USER` (`secrets/GOODREADS.env`); `""` if unset. */
const goodreadsUser = Config.String("GOODREADS_USER").pipe(Config.withDefault(""))

export const command = Command.make("scrape", flags, (flags) =>
  Effect.gen(function*() {
    return yield* run(flags, yield* goodreadsUser, live(flags))
  })).pipe(
    // the run's loggers, for the whole run: stdout, and its log file
    Command.provide(Layer.unwrap(Effect.gen(function*() {
      return RunLog.layer({ dir: PATHS.logs, runs: PATHS.runs, secrets: [yield* goodreadsUser] })
    }))),
    Command.withDescription(
      `Uses the saved Goodreads session, secrets/scrape-fx/auth.json, read in a fresh headless Chromium and never written (it never signs in; signed out or missing: run bun run login in apps/scrape-fx/), fetches every list page, checks that every book is there exactly once, then every book's review page (its shelf must equal the list's) and book page, and writes data/scrape-fx/goodreads.json (not the repo's, which is the mirror's), checked by CUE first. Any failure is named and exits 1; one before that write leaves that file as it was, while a failed upload (--publish), after it, keeps the new one.

A WAF challenge or throttling pauses every request for 80 s, or until the time any Retry-After asks if later (no request starts before it, during a pause or after), checks the session, then goes on from memory, as long as the run can still end before the next scheduled run.

Stdout shows each stage's progress at most every 10 s, retries, timeouts, pauses and failures; data/scrape-fx/logs/ gets one log per run with every line (each attempt's included), the last SCRAPE_LOGS_KEPT (default 100) kept. Every run, passing, failed or stopped (SIGINT, SIGTERM), ends with its block, appended to data/scrape-fx/runs.log (kept forever, never pruned) and logged, so on stdout and in its log too: start and end (UTC), PASS, FAIL or STOPPED, time taken, books written, published, not published or upload failed (its reason); attempts by outcome; requests ok on the first try, retried then ok, or out of attempts; pauses by cause, the time paused, and Retry-After hold-backs with the time held; the session's first read (first try or after retries) and its checks after pauses, ok or failed; each stage's latency (p50, p95, max); a failure's message, and the rejected page kept for it, if any. A run that finds a scrape.log left by one that did not end first appends a DID NOT END block for it: its start, last write and last log line. A rejected page (a 200 that is not a usable page: unknown, signed out, or a WAF challenge) has its body kept in data/scrape-fx/rejected/, across runs, the last SCRAPE_REJECTED_KEPT (default 100); the log names each. GOODREADS_USER is read from secrets/GOODREADS.env; every other number from the environment (src/config.ts); -c or --rate, when given, over SCRAPE_CONCURRENCY or SCRAPE_RATE.`
    )
  )

if (import.meta.main) {
  command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(BunServices.layer),
    // the run logs its own failure, to stdout and its log file
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
