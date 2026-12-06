import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Clock, Config, ConfigProvider, Duration, Effect, Layer } from "effect"
import { Command, Flag } from "effect/cli"
import * as config from "./config.ts"
import { ScrapeError } from "./errors.ts"
import { summary } from "./monitoring.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { Publisher } from "./publisher.ts"
import { RequestPolicy } from "./request-policy.ts"
import * as RunLog from "./run-log.ts"
import { scrape } from "./scrape.ts"
import { Session } from "./session.ts"

/** The repository root: the new app's data goes in its `data/scrape-fx/` (gitignored). */
const ROOT = `${import.meta.dir}/../../..`

/**
 * Where a real run reads and writes, all in `data/scrape-fx/`: never the
 * repo's `goodreads.json`, which is the old app's.
 */
export const PATHS = {
  /** `goodreads.json`, written only by a passing run (CUE first). */
  output: `${ROOT}/data/scrape-fx/goodreads.json`,
  /** The pages, with `--save-pages`: beside `output`, as `bun run reference` reads a saved run. */
  pages: `${ROOT}/data/scrape-fx/pages`,
  /** One log per run, the last 100 kept. */
  logs: `${ROOT}/data/scrape-fx/logs`
}

/** The options of `bun run scrape`, with the old app's defaults (`apps/scrape/src/cli.ts`). */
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
      `Requests in flight at most; 1 is strictly sequential. Default ${config.DEFAULT_CONCURRENCY}.`
    ),
    Flag.withDefault(config.DEFAULT_CONCURRENCY)
  ),
  rate: Flag.String("rate").pipe(
    Flag.withDescription(
      `The maximum number of requests started per second (e.g. 2, or 0.5 for one every 2 s), or "none" for no cap. Default ${config.DEFAULT_RATE}.`
    ),
    Flag.withDefault(String(config.DEFAULT_RATE))
  )
}

export type Flags = {
  readonly publish: boolean
  readonly savePages: boolean
  readonly concurrency: number
  readonly rate: string
}

/**
 * What a real run runs on: Goodreads, signed in with the saved session
 * (read when built: signed out, the run fails before any request), its
 * pages also saved with `--save-pages`; the request policy with `-c` and
 * `--rate` over the other settings (`config.ts`, from the environment);
 * `goodreads.json` at `output`; with `--publish`, the S3 upload.
 */
export const live = (flags: Flags, output = PATHS.output) => {
  const pages = flags.savePages
    ? PageSource.saving(PATHS.pages).pipe(Layer.provide(PageSource.live))
    : PageSource.live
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

/**
 * The config, `-c` and `--rate` over `SCRAPE_CONCURRENCY` and `SCRAPE_RATE`;
 * every other setting as it was (by default, the environment). A bad
 * `--rate` fails the run as a `ConfigError` when its request policy is
 * built, before any request.
 */
export const withFlags = (flags: Pick<Flags, "concurrency" | "rate">) =>
  ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown({ SCRAPE_CONCURRENCY: String(flags.concurrency), SCRAPE_RATE: flags.rate }),
    { asPrimary: true }
  )

/**
 * One run, logged: the settings, then `scrape` for `user` on `layer`; its
 * result (`PASS` or `FAIL`, named) and the run's metrics (`summary`). It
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
  const start = yield* Clock.currentTimeMillis
  const yesNo = (value: boolean) => (value ? "yes" : "no")
  yield* Effect.logInfo(
    `scrape-fx: -c ${flags.concurrency} --rate ${flags.rate}, --publish ${yesNo(flags.publish)}, --save-pages ${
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
        const where = yield* publisher.publish(output)
        yield* Effect.logInfo(`published to ${where}`)
      }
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
    Effect.onInterrupt(() => Effect.logWarning("interrupted (SIGINT or SIGTERM): nothing written")),
    Effect.result
  )
  const took = Duration.format(Duration.millis((yield* Clock.currentTimeMillis) - start))
  for (const line of yield* summary) yield* Effect.logInfo(line)
  if (outcome._tag === "Failure") {
    const error = outcome.failure
    yield* Effect.logError(`FAIL after ${took}: ${error.message}`)
    return yield* error
  }
  const { books, pages, reviewPages, bookPages } = outcome.success
  yield* Effect.logInfo(
    `PASS in ${took}: ${books} books from ${pages} list pages, ${reviewPages} review pages and ${bookPages} book pages; wrote ${output}`
  )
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
      return RunLog.layer({ dir: PATHS.logs, secrets: [yield* goodreadsUser] })
    }))),
    Command.withDescription(
      `Uses the Goodreads session saved by bun run login (secrets/browser-profile/; it never signs in), fetches every list page, checks that every book is there exactly once, then every book's review page (its shelf must equal the list's) and book page, and writes data/scrape-fx/goodreads.json (not the repo's, which is the old app's), checked by CUE first. Any failure is named, exits 1, and leaves that file as it was.

A WAF challenge or throttling pauses every request for 80 s, checks the session, then goes on from memory, as long as the run can still end before the next scheduled run.

Stdout shows each stage's progress at most every 10 s, retries, timeouts, pauses, timings and failures; data/scrape-fx/logs/ gets one log per run with every line (each attempt's included), the last ${RunLog.LOGS_KEPT} kept. GOODREADS_USER is read from secrets/GOODREADS.env; every other number from the environment (src/config.ts), -c and --rate over SCRAPE_CONCURRENCY and SCRAPE_RATE.`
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
