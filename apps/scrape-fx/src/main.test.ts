import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { ConfigProvider, Duration, Effect, Fiber, Layer, Metric, Option } from "effect"
import { Command } from "effect/cli"
import { TestClock, TestConsole } from "effect/testing"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requestSettings } from "./config.ts"
import { reviewPageUrl } from "./domain/review-check.ts"
import { effectTest } from "./effect-test.ts"
import { ScrapeError } from "./errors.ts"
import { type Flags, flags, run, withFlags, withPublisher } from "./main.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { Publisher } from "./publisher.ts"
import { RequestPolicy } from "./request-policy.ts"
import * as RunLog from "./run-log.ts"
import { Session } from "./session.ts"
import { FIXTURE_USER, realList } from "./testing/fake-goodreads.ts"
import { failure, fakePages, type Script, scripted } from "./testing/scripted.ts"

// `bun run scrape`'s run as the command runs it, with the run log in a
// temp dir, on the fake Goodreads' pages from memory, on the test clock.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-main-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** The first 50 rows of the full list: one list page, 101 requests in all. */
const list = realList().slice(0, 50)

const DEFAULTS: Flags = { publish: false, savePages: false, concurrency: Option.some(3), rate: Option.some("none") }

/** Each page after 1 s of test time, so a stage takes long enough to show its progress. */
const slowPages: Script = (url, attempt) => Effect.sleep("1 second").pipe(Effect.andThen(fakePages(list)(url, attempt)))

/**
 * `run` with `flags` on `script`, logged to `dir/logs`, given an hour of
 * test time, with its own metrics: its result, stdout, its one log file's
 * lines, and the scripted Goodreads. The run log is set up (real files)
 * before the clock moves.
 */
const logged = (script: Script, flags: Partial<Flags> = {}, publisher = recording().layer) =>
  Effect.gen(function*() {
    const goodreads = scripted(script)
    const output = join(dir, "goodreads.json")
    const layer = Layer.mergeAll(
      goodreads.layer,
      Outputs.layer({ path: output }).pipe(Layer.provide(BunServices.layer)),
      publisher
    )
    const result = yield* Effect.gen(function*() {
      const fiber = yield* run({ ...DEFAULTS, ...flags }, FIXTURE_USER, layer, output).pipe(
        Effect.result,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 hour")
      return yield* Fiber.join(fiber)
    }).pipe(
      Effect.provide(
        RunLog.layer({ dir: join(dir, "logs"), secrets: [FIXTURE_USER] }).pipe(Layer.provide(BunServices.layer))
      ),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )
    const stdout = (yield* TestConsole.logLines).map(String)
    const logs = yield* Effect.promise(() => readdir(join(dir, "logs")))
    expect(logs).toHaveLength(1)
    const file = yield* Effect.promise(() => readFile(join(dir, "logs", logs[0]!), "utf8"))
    const written = yield* Effect.promise(() => Bun.file(output).exists())
    return { result, stdout, file: file.trimEnd().split("\n"), goodreads, written }
  }).pipe(Effect.provide(TestConsole.layer))

/**
 * A fake upload: records each file it is given, with its books as they
 * were then; or fails with `error`.
 */
const recording = (error?: string) => {
  const uploads: Array<{ path: string; books: number }> = []
  const layer = Layer.succeed(
    Publisher,
    Publisher.of({
      publish: (path) =>
        error === undefined
          ? Effect.promise(() => Bun.file(path).json()).pipe(
            Effect.map((books: ReadonlyArray<unknown>) => {
              uploads.push({ path, books: books.length })
              return "s3://bucket/goodreads.json"
            })
          )
          : Effect.fail(new ScrapeError({ step: "publish", mode: "upload-failed", detail: error }))
    })
  )
  return { uploads, layer }
}

/** The lines with `text` in them. */
const having = (lines: ReadonlyArray<string>, text: string) => lines.filter((line) => line.includes(text))

effectTest(
  "a passing run shows, live, its settings, each stage's start, progress every 10 s and end with its time, retries, the attempts' summary and PASS; its log file has every line and every attempt",
  () =>
    Effect.gen(function*() {
      const RETRIED = reviewPageUrl(list[10]!.id)
      const { result, stdout, file, written } = yield* logged((url, attempt) =>
        url === RETRIED && attempt === 1 ? failure("server-error", { ms: 500 }) : slowPages(url, attempt)
      )
      expect(result._tag).toBe("Success")
      expect(written).toBe(true)
      expect(having(stdout, "scrape-fx: -c 3 --rate none, --publish no, --save-pages no")).toHaveLength(1)
      expect(having(stdout, "message=\"review: 50 pages\"")).toHaveLength(1)
      // 50 review pages, 1 s each, 3 at once: about 17 s, so one progress line at 10 s
      const progress = stdout.filter((line) => /message="review \d+\/50 \d+\.\d\/s"/.test(line))
      expect(progress.length).toBeGreaterThanOrEqual(1)
      expect(having(stdout, "message=\"review: 50 pages in ")).toHaveLength(1)
      expect(having(stdout, "message=\"book: 50 pages in ")).toHaveLength(1)
      // the retry, named, with its page (the user redacted)
      expect(having(stdout, "level=WARN").join("\n")).toContain("server-error: status 503")
      expect(having(stdout, "message=\"attempts: 102 (ok 101, server-error 1)\"")).toHaveLength(1)
      expect(having(stdout, "message=\"review attempts: 51, median 1000 ms")).toHaveLength(1)
      expect(having(stdout, "message=\"pauses: 0\"")).toHaveLength(1)
      expect(having(stdout, "message=\"PASS in ")).toHaveLength(1)
      expect(having(stdout, "/review/list/[redacted]").length + having(stdout, FIXTURE_USER).length).toBe(0)
      // every line has the run's time so far
      expect(stdout.slice(0, -1).every((line) => / run=\d+ms/.test(line))).toBe(true)
      // the file: stdout's lines (but where the log went), and one Debug line per attempt
      expect(file.filter((line) => !line.includes("level=DEBUG"))).toEqual(stdout.slice(0, -1))
      expect(having(file, "level=DEBUG")).toHaveLength(102)
      expect(having(file, `GET ${RETRIED}: server-error in 500 ms`)).toHaveLength(1)
      expect(stdout.at(-1)).toContain(`log: ${join(dir, "logs", "scrape-until-")}`)
    })
)

effectTest(
  "a pause and a failure are shown: the pause's trouble, then FAIL with the failure, named",
  () =>
    Effect.gen(function*() {
      const CHALLENGED = reviewPageUrl(list[20]!.id)
      const BROKEN = reviewPageUrl(list[30]!.id)
      const { result, stdout, written } = yield* logged((url, attempt) =>
        url === CHALLENGED && attempt === 1
          ? failure("waf-challenge")
          : url === BROKEN
          ? failure("http-error")
          : slowPages(url, attempt)
      )
      expect(result._tag).toBe("Failure")
      expect(written).toBe(false)
      expect(having(stdout, "message=\"pause 1m 20s after waf-challenge: status 202")).toHaveLength(1)
      expect(having(stdout, "message=\"pauses: 1\"")).toHaveLength(1)
      const fail = having(stdout, "level=ERROR")
      expect(fail).toHaveLength(1)
      expect(fail[0]).toContain("FAIL after ")
      expect(fail[0]).toContain("pages http-error: http-error")
    })
)

effectTest(
  "--publish: a passing run uploads its goodreads.json, as written, and says where; every passing run, changed or not",
  () =>
    Effect.gen(function*() {
      const publisher = recording()
      const first = yield* logged(fakePages(list), { publish: true }, publisher.layer)
      expect(first.result._tag).toBe("Success")
      expect(having(first.stdout, "--publish yes")).toHaveLength(1)
      expect(having(first.stdout, "message=\"published to s3://bucket/goodreads.json\"")).toHaveLength(1)
      // the same goodreads.json again: uploaded again (each run its own log)
      yield* Effect.promise(() => rm(join(dir, "logs"), { recursive: true }))
      yield* logged(fakePages(list), { publish: true }, publisher.layer)
      const output = join(dir, "goodreads.json")
      expect(publisher.uploads).toEqual([{ path: output, books: 50 }, { path: output, books: 50 }])
    })
)

effectTest("--publish: a failed run uploads nothing", () =>
  Effect.gen(function*() {
    const BROKEN = reviewPageUrl(list[30]!.id)
    const publisher = recording()
    const { result } = yield* logged(
      (url, attempt) => url === BROKEN ? failure("http-error") : fakePages(list)(url, attempt),
      { publish: true },
      publisher.layer
    )
    expect(result._tag).toBe("Failure")
    expect(publisher.uploads).toEqual([])
  }))

effectTest(
  "--publish: a failed upload fails the run, named in its FAIL; goodreads.json stays written",
  () =>
    Effect.gen(function*() {
      const { result, stdout, written } = yield* logged(
        fakePages(list),
        { publish: true },
        recording("Access Denied").layer
      )
      expect(result._tag).toBe("Failure")
      expect(written).toBe(true)
      const fail = having(stdout, "level=ERROR")
      expect(fail).toHaveLength(1)
      expect(fail[0]).toContain("FAIL after ")
      expect(fail[0]).toContain("publish upload-failed: Access Denied")
      expect(having(stdout, "PASS in ")).toEqual([])
    })
)

effectTest("without --publish, nothing is uploaded", () =>
  Effect.gen(function*() {
    const publisher = recording()
    const { result, stdout } = yield* logged(fakePages(list), {}, publisher.layer)
    expect(result._tag).toBe("Success")
    expect(publisher.uploads).toEqual([])
    expect(having(stdout, "published")).toEqual([])
  }))

effectTest(
  "--publish with S3 variables unset or empty fails the run, naming each, before the session is read or any request",
  () =>
    Effect.gen(function*() {
      const reads: Array<string> = []
      const requested: Array<string> = []
      const source = Layer.succeed(
        PageSource,
        PageSource.of({ get: (url) => Effect.sync(() => requested.push(url)).pipe(Effect.as("")) })
      )
      const session = Session.fromReader(async () => {
        reads.push("read")
        return { ok: true, cookie: "", userAgent: "" }
      })
      const output = join(dir, "goodreads.json")
      const layer = withPublisher(
        true,
        Layer.mergeAll(
          RequestPolicy.layer.pipe(Layer.provide(source), Layer.provide(session)),
          Outputs.layer({ path: output }).pipe(Layer.provide(BunServices.layer))
        )
      ).pipe(
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ S3_ACCESS_KEY_ID: "AKIATESTKEY", S3_BUCKET: "" }))
        )
      )
      const error = yield* Effect.flip(run({ ...DEFAULTS, publish: true }, FIXTURE_USER, layer, output))
      expect(error).toMatchObject({
        step: "setup",
        mode: "missing-credentials",
        detail: "unset: S3_SECRET_ACCESS_KEY, S3_BUCKET, S3_REGION (secrets/S3.env)"
      })
      expect(reads).toEqual([])
      expect(requested).toEqual([])
    })
)

test("--help lists the options with the old app's defaults and the environment variable each overrides, and runs nothing", async () => {
  const help = Bun.spawn([process.execPath, "src/main.ts", "--help"], { cwd: `${import.meta.dir}/..`, stdout: "pipe" })
  const text = await new Response(help.stdout).text()
  expect(await help.exited).toBe(0)
  for (const option of ["--publish", "--save-pages", "--concurrency, -c integer", "--rate string"]) {
    expect(text).toContain(option)
  }
  expect(text).toContain("strictly sequential. Overrides SCRAPE_CONCURRENCY; default 3.")
  expect(text).toContain("for no cap. Overrides SCRAPE_RATE; default 6.")
})

/** The options `bun run scrape` parses from `args`. */
const parsed = (args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const seen: Array<Flags> = []
    const probe = Command.make("scrape", flags, (given) => Effect.sync(() => seen.push(given)))
    yield* Command.runWith(probe, { version: "0" })(args).pipe(Effect.provide(BunServices.layer))
    return seen[0]!
  })

/** The request settings a run reads for `args` on the command line and `env` as its environment. */
const settingsFor = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function*() {
    const given = yield* parsed(args)
    return yield* requestSettings.pipe(
      Effect.provide(withFlags(given).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))))
    )
  })

effectTest("precedence: -c and --rate given beat SCRAPE_CONCURRENCY and SCRAPE_RATE", () =>
  Effect.gen(function*() {
    const env = { SCRAPE_CONCURRENCY: "5", SCRAPE_RATE: "2", SCRAPE_REQUEST_TIMEOUT: "20 seconds" }
    const settings = yield* settingsFor(["-c", "1", "--rate", "0.5"], env)
    expect(settings.concurrency).toBe(1)
    expect(settings.rate).toBe(0.5)
    // every other setting stays the environment's
    expect(Duration.toMillis(settings.requestTimeout)).toBe(20_000)
    expect((yield* settingsFor(["--rate", "none"], env)).rate).toBe("none")
  }))

effectTest("precedence: with no flag, SCRAPE_CONCURRENCY and SCRAPE_RATE are used", () =>
  Effect.gen(function*() {
    const settings = yield* settingsFor([], { SCRAPE_CONCURRENCY: "5", SCRAPE_RATE: "2" })
    expect(settings.concurrency).toBe(5)
    expect(settings.rate).toBe(2)
    // one flag given, the other from the environment
    const mixed = yield* settingsFor(["-c", "1"], { SCRAPE_CONCURRENCY: "5", SCRAPE_RATE: "2" })
    expect([mixed.concurrency, mixed.rate]).toEqual([1, 2])
  }))

effectTest(
  "precedence: with neither a flag nor the environment, the defaults: -c 3, --rate 6",
  () =>
    Effect.gen(function*() {
      const settings = yield* settingsFor([])
      expect([settings.concurrency, settings.rate]).toEqual([3, 6])
    })
)

effectTest("a bad --rate is a ConfigError when the settings are read", () =>
  Effect.gen(function*() {
    const bad = yield* Effect.flip(settingsFor(["--rate", "fast"]))
    expect(bad._tag).toBe("ConfigError")
  }))

effectTest("a bad --rate fails the run as bad-config, before any request", () =>
  Effect.gen(function*() {
    const requested: Array<string> = []
    const source = Layer.succeed(
      PageSource,
      PageSource.of({ get: (url) => Effect.sync(() => requested.push(url)).pipe(Effect.as("")) })
    )
    const output = join(dir, "goodreads.json")
    const layer = Layer.mergeAll(
      RequestPolicy.layer.pipe(Layer.provide(source), Layer.provide(Session.none)),
      Outputs.layer({ path: output }).pipe(Layer.provide(BunServices.layer)),
      recording().layer
    ).pipe(Layer.provide(withFlags({ concurrency: Option.none(), rate: Option.some("fast") })))
    const error = yield* Effect.flip(run({ ...DEFAULTS, rate: Option.some("fast") }, FIXTURE_USER, layer, output))
    expect(error).toMatchObject({ step: "setup", mode: "bad-config" })
    expect(requested).toEqual([])
  }))

effectTest(
  "with no options, the command line gives no --publish, no --save-pages, and no -c or --rate",
  () =>
    Effect.gen(function*() {
      expect(yield* parsed([])).toEqual({
        publish: false,
        savePages: false,
        concurrency: Option.none(),
        rate: Option.none()
      })
    })
)
