import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { ConfigProvider, Duration, Effect, Fiber, Layer, Metric, Option } from "effect"
import { Command } from "effect/cli"
import { TestClock, TestConsole } from "effect/testing"
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requestSettings } from "./config.ts"
import type { PageState } from "./domain/classify.ts"
import { reviewPageUrl } from "./domain/review-check.ts"
import { effectTest } from "./effect-test.ts"
import { ScrapeError } from "./errors.ts"
import { type Flags, flags, run, withFlags, withPublisher } from "./main.ts"
import { Outputs } from "./outputs.ts"
import { PageSource } from "./page-source.ts"
import { Publisher } from "./publisher.ts"
import { RejectedPages } from "./rejected-pages.ts"
import { RequestPolicy } from "./request-policy.ts"
import * as RunLog from "./run-log.ts"
import { type Credentials, Session } from "./session.ts"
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
 * test time (or stopped after `stopAfter`), with its own metrics: its exit,
 * stdout, its own log file's lines, `runs.log`'s lines, and the scripted
 * Goodreads, its session read by `read` if given (else a fake one). The run
 * log is set up (real files) before the clock moves.
 */
const logged = (
  script: Script,
  { flags = {}, publisher = recording().layer, stopAfter, read }: {
    flags?: Partial<Flags>
    publisher?: Layer.Layer<Publisher>
    stopAfter?: Duration.Input
    read?: Effect.Effect<Credentials, ScrapeError>
  } = {}
) =>
  Effect.gen(function*() {
    const goodreads = scripted(script, {}, Effect.void, read)
    const output = join(dir, "goodreads.json")
    const layer = Layer.mergeAll(
      goodreads.layer,
      Outputs.layer({ path: output }).pipe(Layer.provide(BunServices.layer)),
      publisher
    )
    const result = yield* Effect.gen(function*() {
      const fiber = yield* run({ ...DEFAULTS, ...flags }, FIXTURE_USER, layer, output).pipe(Effect.forkChild)
      if (stopAfter === undefined) yield* TestClock.adjust("1 hour")
      else {
        yield* TestClock.adjust(stopAfter)
        yield* Fiber.interrupt(fiber)
      }
      return yield* Fiber.await(fiber)
    }).pipe(
      Effect.provide(
        RunLog.layer({ dir: join(dir, "logs"), runs: join(dir, "runs.log"), secrets: [FIXTURE_USER] }).pipe(
          Layer.provide(BunServices.layer)
        )
      ),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )
    const stdout = (yield* TestConsole.logLines).map(String)
    const logs = (yield* Effect.promise(() => readdir(join(dir, "logs")))).filter((name) =>
      !name.endsWith("-interrupted.log")
    )
    expect(logs).toHaveLength(1)
    const file = yield* Effect.promise(() => readFile(join(dir, "logs", logs[0]!), "utf8"))
    const written = yield* Effect.promise(() => Bun.file(output).exists())
    const runs = yield* Effect.promise(() => readFile(join(dir, "runs.log"), "utf8").catch(() => ""))
    return { result, stdout, file: file.trimEnd().split("\n"), runs: runs.split("\n"), goodreads, written }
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

/** The block `runs.log` gets for one passing run on `list` at 1 s a page, a review page retried once. */
const PASS_BLOCK = [
  "attempts  102: ok 101 · server-error 1",
  "requests  101: first try 100 · retried ok 1 · out of attempts 0",
  "pauses    0 · Retry-After holds 0",
  "latency      p50      p95      max",
  "  list     1.000s   1.000s   1.000s",
  "  review   1.000s   1.000s   1.000s",
  "  book     1.000s   1.000s   1.000s"
]

/**
 * A block's header from the start of test time: its end and time taken are
 * not pinned (the run log ends after the test's hour, or real I/O).
 */
const header = (outcome: string, rest = "") =>
  new RegExp(`^--- 1970-01-01 00:00Z → \\d\\d:\\d\\dZ {2}${outcome} (\\d+h )?(\\d+m )?\\d+s${rest}$`)

/** The `message="…"` of each logfmt line in `lines`. */
const messages = (lines: ReadonlyArray<string>) =>
  lines.map((line) => {
    const message: unknown = JSON.parse(/message=("(?:[^"\\]|\\.)*")/.exec(line)?.[1] ?? "\"\"")
    return String(message)
  })

effectTest(
  "a passing run shows, live, its settings, each stage's start, progress every 10 s and end with its time, retries, then its runs.log block; its log file has every line and every attempt",
  () =>
    Effect.gen(function*() {
      const RETRIED = reviewPageUrl(list[10]!.id)
      const { result, stdout, file, runs, written } = yield* logged((url, attempt) =>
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
      expect(having(stdout, "/review/list/[redacted]").length + having(stdout, FIXTURE_USER).length).toBe(0)
      // runs.log: one block, its header then the metrics
      expect(runs.at(-1)).toBe("")
      expect(runs[0]).toMatch(header("PASS", "  50 books  not published"))
      expect(runs.slice(1, -1)).toEqual(PASS_BLOCK)
      // the same lines end stdout (then where the log went), and the old summary is gone
      const block = stdout.slice(-runs.length, -1)
      expect(messages(block)).toEqual(runs.slice(0, -1))
      expect(having(stdout, "attempts:").length + having(stdout, "PASS in ").length).toBe(0)
      expect(having(stdout, "message=\"pauses:").length + having(stdout, "median").length).toBe(0)
      // every line before the block has the run's time so far
      expect(stdout.slice(0, -runs.length).every((line) => / run=\d+ms/.test(line))).toBe(true)
      // the file: stdout's lines (but where the log went), and one Debug line per attempt
      expect(file.filter((line) => !line.includes("level=DEBUG"))).toEqual(stdout.slice(0, -1))
      expect(having(file, "level=DEBUG")).toHaveLength(102)
      expect(having(file, `GET ${RETRIED}: server-error in 500 ms`)).toHaveLength(1)
      expect(stdout.at(-1)).toContain(`log: ${join(dir, "logs", "scrape-until-")}`)
    })
)

/** The line of `lines` that starts with `label`. */
const line = (lines: ReadonlyArray<string>, label: string) => lines.find((l) => l.startsWith(`${label} `))

effectTest(
  "requests: one retried then ok, one out of attempts (6 failures, a pause, then ok) and the rest on the first try",
  () =>
    Effect.gen(function*() {
      const OUT = reviewPageUrl(list[5]!.id)
      const RETRIED = reviewPageUrl(list[6]!.id)
      const { result, runs } = yield* logged((url, attempt) =>
        (url === OUT && attempt <= 6) || (url === RETRIED && attempt === 1)
          ? failure("server-error")
          : fakePages(list)(url, attempt)
      )
      expect(result._tag).toBe("Success")
      expect(line(runs, "attempts")).toBe("attempts  108: ok 101 · server-error 7")
      expect(line(runs, "requests")).toBe("requests  101: first try 99 · retried ok 1 · out of attempts 1")
    })
)

/** The book id of a book page's URL, if it is one. */
const bookOf = (url: string) => /\/book\/show\/(\d+)/.exec(url)?.[1]

effectTest(
  "pauses: a WAF challenge and throttling (10 temporary failures in a row) show by cause, with the time paused and the session checks",
  () =>
    Effect.gen(function*() {
      const CHALLENGED = reviewPageUrl(list[20]!.id)
      // the first 3 book pages, in flight together, fail their first 4
      // attempts: the 10th failure in a row is throttling
      const FAILING = new Set(list.slice(0, 3).map((row) => row.bookId))
      const { result, runs } = yield* logged((url, attempt) =>
        (url === CHALLENGED && attempt === 1)
          ? failure("waf-challenge")
          : FAILING.has(bookOf(url) ?? "") && attempt <= 4
          ? failure("server-error")
          : slowPages(url, attempt)
      )
      expect(result._tag).toBe("Success")
      expect(line(runs, "pauses")).toBe(
        "pauses    2 (throttled 1, waf-challenge 1) · paused 2m 40s · Retry-After holds 0"
      )
      expect(line(runs, "session")).toBe("session   checks 2 ok, 0 failed")
    })
)

effectTest(
  "Retry-After: each is a hold-back with the time it held; one over 60 s is also a pause, by its cause",
  () =>
    Effect.gen(function*() {
      const HELD = reviewPageUrl(list[5]!.id)
      const LONG = list[5]!.bookId
      // a 30 s hold, then, once the reviews are done, a 120 s one: a pause until it ends
      const { result, runs } = yield* logged((url, attempt) =>
        url === HELD && attempt === 1
          ? failure("too-many-requests", { retryAfter: 30 })
          : bookOf(url) === LONG && attempt === 1
          ? failure("too-many-requests", { retryAfter: 120 })
          : fakePages(list)(url, attempt)
      )
      expect(result._tag).toBe("Success")
      expect(line(runs, "pauses")).toBe(
        "pauses    1 (Retry-After 1) · paused 2m 0s · Retry-After holds 2 · held 2m 30s"
      )
    })
)

effectTest(
  "session: read on the first try, or after a retry (the home page timed out, read again after a pause), with its checks",
  () =>
    Effect.gen(function*() {
      const signedIn = Effect.succeed({ cookie: "a=1", userAgent: "Chrome" })
      const first = yield* logged(fakePages(list), { read: signedIn })
      expect(line(first.runs, "session")).toBe("session   read first try · checks 0 ok, 0 failed")
      yield* Effect.promise(() => rm(join(dir, "logs"), { recursive: true }))
      let reads = 0
      const timedOutOnce = Effect.suspend(() =>
        reads++ === 0
          ? Effect.fail(new ScrapeError({ step: "login", mode: "error", detail: "goto: Timeout 20000ms exceeded." }))
          : signedIn
      )
      const { result, runs } = yield* logged(fakePages(list), { read: timedOutOnce })
      expect(result._tag).toBe("Success")
      expect(line(runs.slice(first.runs.length - 1), "session")).toBe(
        "session   read after 1 retry · checks 0 ok, 0 failed"
      )
    })
)

effectTest(
  "session: a run that fails at the session read, before any request, still shows its session line",
  () =>
    Effect.gen(function*() {
      const signedOut = Effect.fail(new ScrapeError({ step: "login", mode: "signed-out", detail: "signed out" }))
      const { result, runs, goodreads } = yield* logged(fakePages(list), { read: signedOut })
      expect(result._tag).toBe("Failure")
      expect(goodreads.urls()).toHaveLength(0)
      expect(runs[0]).toMatch(header("FAIL", "  not published"))
      expect(runs.slice(1)).toEqual([
        "session   not read (1 failed) · checks 0 ok, 0 failed",
        "failure   login signed-out: signed out",
        ""
      ])
    })
)

effectTest(
  "a multi-line failure stays on its one runs.log line: line breaks and other control characters escaped",
  () =>
    Effect.gen(function*() {
      const detail = "goodreads.json: conflicting values\n    0: 1\r\n\tand\u0007 2"
      const failed = Effect.fail(new ScrapeError({ step: "login", mode: "signed-out", detail }))
      const { stdout, runs } = yield* logged(fakePages(list), { read: failed })
      const FAILURE = "failure   login signed-out: goodreads.json: conflicting values\\n    0: 1\\r\\n\\tand\\u0007 2"
      expect(runs.slice(1)).toEqual(["session   not read (1 failed) · checks 0 ok, 0 failed", FAILURE, ""])
      // the same line on stdout
      expect(messages(having(stdout, "level=ERROR")).at(-1)).toBe(FAILURE)
    })
)

effectTest(
  "a pause and a failure are shown: the pause's trouble, then FAIL with the failure, named",
  () =>
    Effect.gen(function*() {
      const CHALLENGED = reviewPageUrl(list[20]!.id)
      const BROKEN = reviewPageUrl(list[30]!.id)
      const { result, stdout, runs, written } = yield* logged((url, attempt) =>
        url === CHALLENGED && attempt === 1
          ? failure("waf-challenge")
          : url === BROKEN
          ? failure("http-error")
          : slowPages(url, attempt)
      )
      expect(result._tag).toBe("Failure")
      expect(written).toBe(false)
      expect(having(stdout, "message=\"pause 1m 20s after waf-challenge: status 202")).toHaveLength(1)
      // runs.log: FAIL, no books, the pause counted, the failure named
      expect(runs[0]).toMatch(header("FAIL", "  not published"))
      expect(runs.slice(1)).toEqual([
        "attempts  33: ok 29 · interrupted 2 · http-error 1 · waf-challenge 1",
        "requests  29: first try 28 · retried ok 1 · out of attempts 0",
        "pauses    1 (waf-challenge 1) · paused 1m 20s · Retry-After holds 0",
        "session   checks 1 ok, 0 failed",
        "latency      p50      p95      max",
        "  list     1.000s   1.000s   1.000s",
        "  review   1.000s   1.000s   1.000s",
        "failure   pages http-error: http-error",
        ""
      ])
      // the block, at error level, ends stdout (then where the log went); no FAIL after …
      const fail = having(stdout, "level=ERROR")
      expect(messages(fail)).toEqual(runs.slice(0, -1))
      expect(stdout.slice(-runs.length, -1)).toEqual(fail)
      expect(having(stdout, "FAIL after ")).toEqual([])
    })
)

effectTest(
  "a run interrupted (SIGINT or SIGTERM) writes a STOPPED block with the counts it had, at warning level; stopped before its write, nothing written",
  () =>
    Effect.gen(function*() {
      const { result, stdout, runs, written } = yield* logged(slowPages, { stopAfter: "5 seconds" })
      expect(result._tag).toBe("Failure")
      expect(written).toBe(false)
      expect(having(stdout, "message=\"interrupted (SIGINT or SIGTERM)\"")).toHaveLength(1)
      expect(runs[0]).toBe("--- 1970-01-01 00:00Z → 00:00Z  STOPPED 5s  not published")
      // the list page, then 4 s of review pages, 3 at a time: 12 done, 3 stopped
      expect(runs.slice(1)).toEqual([
        "attempts  16: ok 13 · interrupted 3",
        "requests  13: first try 13 · retried ok 0 · out of attempts 0",
        "pauses    0 · Retry-After holds 0",
        "latency      p50      p95      max",
        "  list     1.000s   1.000s   1.000s",
        "  review   1.000s   1.000s   1.000s",
        ""
      ])
      expect(messages(having(stdout, "level=WARN").slice(-runs.length + 1))).toEqual(runs.slice(0, -1))
    })
)

effectTest(
  "a scrape.log left by a run that did not end gets a DID NOT END block (its start, last write and last line) before the new run's own block",
  () =>
    Effect.gen(function*() {
      const LAST = `timestamp=2026-12-04T12:30:04.250Z level=DEBUG fiber=#9 message="GET ${
        reviewPageUrl(list[3]!.id)
      }: ok in 612 ms" run=1199000ms`
      yield* Effect.promise(async () => {
        const live = join(dir, "logs", RunLog.LIVE_LOG)
        await mkdir(join(dir, "logs"))
        await writeFile(
          live,
          `timestamp=2026-12-04T12:10:05.000Z level=INFO fiber=#1 message="scrape-fx: -c 3 --rate 6" run=0ms\n${LAST}\n`
        )
        const at = new Date(Date.UTC(2026, 11, 4, 12, 30, 5))
        await utimes(live, at, at)
      })
      const { result, stdout, runs } = yield* logged(fakePages(list))
      expect(result._tag).toBe("Success")
      expect(runs.slice(0, 2)).toEqual([
        "--- 2026-12-04 12:10Z → 12:30Z  DID NOT END 20m 0s",
        `last log  ${LAST}`
      ])
      expect(runs[2]).toMatch(header("PASS", "  50 books  not published"))
      // said first, live and in the new run's log, then where the old log went
      expect(messages(stdout.slice(0, 2))).toEqual(runs.slice(0, 2))
      expect(stdout[2]).toContain("log: archived a run that did not end")
      const files = yield* Effect.promise(() => readdir(join(dir, "logs")))
      expect(files).toContain("scrape-until-2026-12-04T12-30-05Z-interrupted.log")
    })
)

effectTest(
  "a failed run on a rejected page names, after its failure, the file that page was kept in; not another page's",
  () =>
    Effect.gen(function*() {
      const CHALLENGED = reviewPageUrl(list[20]!.id)
      const SIGNED_OUT = reviewPageUrl(list[30]!.id)
      const rejected = yield* Effect.service(RejectedPages).pipe(
        Effect.provide(RejectedPages.layer(join(dir, "rejected")).pipe(Layer.provide(BunServices.layer)))
      )
      // each a 200 that is not a usable page, kept as PageSource keeps it, then failed
      const rejectedPage = (url: string, kind: PageState) =>
        rejected.keep({ url, kind, body: `<html>${kind}</html>` }).pipe(
          Effect.andThen(
            Effect.fail(new ScrapeError({ step: "pages", mode: kind, detail: `the page is ${kind}`, url }))
          )
        )
      const { result, runs } = yield* logged((url, attempt) =>
        url === CHALLENGED && attempt === 1
          ? rejectedPage(url, "waf-challenge")
          : url === SIGNED_OUT
          ? rejectedPage(url, "signed-out")
          : slowPages(url, attempt)
      )
      expect(result._tag).toBe("Failure")
      const kept = (yield* Effect.promise(() => readdir(join(dir, "rejected")))).sort()
      expect(kept).toHaveLength(2)
      const signedOut = kept.find((name) => name.includes("-signed-out-"))!
      expect(runs.slice(-3)).toEqual([
        `failure   pages signed-out: the page is signed-out (${SIGNED_OUT})`,
        `rejected  ${join(dir, "rejected", signedOut)}`,
        ""
      ])
      // the same page challenged once (kept), then failed otherwise: no rejected line
      yield* Effect.promise(() => rm(join(dir, "logs"), { recursive: true }))
      const again = yield* logged((url, attempt) =>
        url === SIGNED_OUT && attempt === 1
          ? rejectedPage(url, "waf-challenge")
          : url === SIGNED_OUT
          ? Effect.fail(new ScrapeError({ step: "pages", mode: "http-error", detail: "status 404", url }))
          : slowPages(url, attempt)
      )
      const block = again.runs.slice(runs.length - 1)
      expect(line(block, "failure")).toBe(`failure   pages http-error: status 404 (${SIGNED_OUT})`)
      expect(line(block, "rejected")).toBeUndefined()
    })
)

effectTest("runs.log has the Goodreads user redacted, as stdout and the run's log", () =>
  Effect.gen(function*() {
    const { runs } = yield* logged((url, attempt) =>
      url.includes("/review/list/")
        ? Effect.fail(new ScrapeError({ step: "pages", mode: "http-error", detail: "status 404", url }))
        : fakePages(list)(url, attempt)
    )
    expect(runs.at(-2)).toStartWith("failure   ")
    expect(runs.at(-2)).toContain("/review/list/[redacted]")
    expect(runs.join("\n")).not.toContain(FIXTURE_USER)
  }))

effectTest(
  "--publish: a passing run uploads its goodreads.json, as written, and says where; every passing run, changed or not",
  () =>
    Effect.gen(function*() {
      const publisher = recording()
      const first = yield* logged(fakePages(list), { flags: { publish: true }, publisher: publisher.layer })
      expect(first.result._tag).toBe("Success")
      expect(having(first.stdout, "--publish yes")).toHaveLength(1)
      expect(having(first.stdout, "message=\"published to s3://bucket/goodreads.json\"")).toHaveLength(1)
      expect(first.runs[0]).toMatch(header("PASS", "  50 books  published"))
      // the same goodreads.json again: uploaded again (each run its own log)
      yield* Effect.promise(() => rm(join(dir, "logs"), { recursive: true }))
      yield* logged(fakePages(list), { flags: { publish: true }, publisher: publisher.layer })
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
      { flags: { publish: true }, publisher: publisher.layer }
    )
    expect(result._tag).toBe("Failure")
    expect(publisher.uploads).toEqual([])
  }))

effectTest(
  "--publish: a failed upload after a good write fails the run, upload failed in its header and named in its failure; goodreads.json stays written",
  () =>
    Effect.gen(function*() {
      const { result, stdout, written } = yield* logged(
        fakePages(list),
        { flags: { publish: true }, publisher: recording("Access Denied").layer }
      )
      expect(result._tag).toBe("Failure")
      expect(written).toBe(true)
      const fail = messages(having(stdout, "level=ERROR"))
      expect(fail[0]).toMatch(header("FAIL", "  50 books  upload failed: Access Denied"))
      expect(fail.at(-1)).toBe("failure   publish upload-failed: Access Denied")
      expect(having(stdout, "PASS")).toEqual([])
    })
)

effectTest("without --publish, nothing is uploaded", () =>
  Effect.gen(function*() {
    const publisher = recording()
    const { result, stdout, runs } = yield* logged(fakePages(list), { publisher: publisher.layer })
    expect(result._tag).toBe("Success")
    expect(publisher.uploads).toEqual([])
    expect(having(stdout, "published to")).toEqual([])
    expect(runs[0]).toMatch(header("PASS", "  50 books  not published"))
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
      const session = Session.fromReader(Effect.sync(() => {
        reads.push("read")
        return { cookie: "", userAgent: "" }
      }))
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
  expect(text).toContain("data/scrape-fx/runs.log")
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
