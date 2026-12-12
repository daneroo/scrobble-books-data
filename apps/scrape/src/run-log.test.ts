import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { ConfigProvider, Effect, Layer, Metric } from "effect"
import { TestConsole } from "effect/testing"
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import * as RunLog from "./run-log.ts"

/** The logs directory, in a temp dir with `runs.log` beside it. */
let root: string
let dir: string
let runs: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "scrape-logs-"))
  dir = join(root, "logs")
  runs = join(root, "runs.log")
  await mkdir(dir)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/**
 * `body` with the run log in `dir`, `env` as the config, its own metrics;
 * then what stdout got, and the files in `dir`.
 */
const logged = <A, E>(
  body: Effect.Effect<A, E>,
  secrets: ReadonlyArray<string> = [],
  env: Record<string, string> = {}
) =>
  Effect.gen(function*() {
    yield* body.pipe(
      Effect.provide(RunLog.layer({ dir, runs, secrets })),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )
    const stdout = (yield* TestConsole.logLines).map(String)
    const files = (yield* Effect.promise(() => readdir(dir))).sort()
    return { stdout, files }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(TestConsole.layer, BunServices.layer, ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
    )
  )

/** `count` earlier logs in `dir`, an hour apart, the oldest first: `run-until-old-000.log`… */
const earlierLogs = (count: number) =>
  Effect.promise(async () => {
    for (let i = 0; i < count; i++) {
      const name = join(dir, `run-until-old-${String(i).padStart(3, "0")}.log`)
      await writeFile(name, `run ${i}\n`)
      const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000)
      await utimes(name, at, at)
    }
  })

/** A runs.log block's memory line: the numbers vary from run to run. */
const MEMORY = /^memory {4}rss \d+ MB · heap \d+ MB$/

/** `text`'s lines, each memory line as `memory …`. */
const memoryless = (text: string) => text.split("\n").map((line) => (MEMORY.test(line) ? "memory …" : line))

/** The lines with `text` in them. */
const having = (lines: ReadonlyArray<string>, text: string) => lines.filter((line) => line.includes(text))

const read = (name: string) => Effect.promise(() => readFile(join(dir, name), "utf8"))

effectTest(
  "stdout gets the lines from Info up; the log file every line, Debug included, then the run's runs.log block; at the end it is renamed with the end time and said",
  () =>
    Effect.gen(function*() {
      const { stdout, files } = yield* logged(
        Effect.gen(function*() {
          yield* Effect.logInfo("review 372/1457 5.8/s")
          yield* Effect.logDebug("GET https://www.goodreads.com/review/show/1: ok in 612 ms")
          yield* Effect.logWarning("timeout: no full answer in 15s")
          yield* Effect.logError("FAIL after 1s: pages throttled")
        }).pipe(Effect.withLogSpan("run"))
      )
      expect(files).toEqual(["run-until-1970-01-01T00-00-00Z.log"])
      const lines = (yield* read(files[0]!)).trimEnd().split("\n")
      expect(lines).toHaveLength(6)
      expect(lines[0]).toContain("level=INFO")
      expect(lines[0]).toContain("message=\"review 372/1457 5.8/s\"")
      expect(lines[0]).toContain("run=0ms")
      expect(lines[1]).toContain("level=DEBUG")
      expect(lines[1]).toContain("ok in 612 ms")
      expect(lines[2]).toContain("level=WARN")
      expect(lines[3]).toContain("level=ERROR")
      // the run's block: no metrics, so its header, then the memory held
      const BLOCK = "--- 1970-01-01 00:00Z → 00:00Z  PASS 0s  not published"
      expect(lines[4]).toContain(`message="${BLOCK}"`)
      expect(lines[5]).toMatch(/message="memory {4}rss \d+ MB · heap \d+ MB"/)
      expect(memoryless(yield* Effect.promise(() => readFile(runs, "utf8")))).toEqual([BLOCK, "memory …", ""])
      // stdout: the same lines but the Debug one, then where the log is
      expect(stdout).toHaveLength(6)
      expect(stdout.some((line) => line.includes("level=DEBUG"))).toBe(false)
      expect(stdout.slice(0, 5)).toEqual([lines[0]!, lines[2]!, lines[3]!, lines[4]!, lines[5]!])
      expect(stdout[5]).toContain(`log: ${join(dir, files[0]!)}`)
    })
)

effectTest("only the last 100 logs are kept by default: the oldest go when a run ends", () =>
  Effect.gen(function*() {
    yield* earlierLogs(105)
    const { files } = yield* logged(Effect.logInfo("a run"))
    expect(files).toHaveLength(100)
    expect(files).toContain("run-until-1970-01-01T00-00-00Z.log")
    // 106 logs: the 6 oldest are gone
    const kept = files.filter((name) => name.startsWith("run-until-old-"))
    expect(kept).toHaveLength(99)
    expect(kept[0]).toBe("run-until-old-006.log")
  }))

effectTest("SCRAPE_LOGS_KEPT sets how many logs are kept", () =>
  Effect.gen(function*() {
    yield* earlierLogs(5)
    const { files } = yield* logged(Effect.logInfo("a run"), [], { SCRAPE_LOGS_KEPT: "3" })
    expect(files).toEqual([
      "run-until-1970-01-01T00-00-00Z.log",
      "run-until-old-003.log",
      "run-until-old-004.log"
    ])
  }))

effectTest(
  "a log left by a run that did not end is archived as interrupted, with its last write's time, and said",
  () =>
    Effect.gen(function*() {
      yield* Effect.promise(async () => {
        const live = join(dir, RunLog.LIVE_LOG)
        await writeFile(live, "a run that did not end\n")
        const at = new Date(Date.UTC(2026, 11, 4, 12, 30, 5))
        await utimes(live, at, at)
      })
      const { stdout, files } = yield* logged(Effect.logInfo("the next run"))
      expect(files).toEqual([
        "run-until-1970-01-01T00-00-00Z.log",
        "run-until-2026-12-04T12-30-05Z-interrupted.log"
      ])
      expect(yield* read("run-until-2026-12-04T12-30-05Z-interrupted.log")).toBe("a run that did not end\n")
      // its block, appended to runs.log first, said first, then where it went
      expect((yield* Effect.promise(() => readFile(runs, "utf8"))).split("\n").slice(0, 2)).toEqual([
        "--- ? → 2026-12-04 12:30Z  DID NOT END",
        "last log  a run that did not end"
      ])
      expect(stdout[0]).toContain("DID NOT END")
      expect(stdout[2]).toContain("log: archived a run that did not end")
      expect(yield* read(files[0]!)).toContain("log: archived a run that did not end")
    })
)

effectTest(
  "a leftover scrape.log still gets its DID NOT END block, and the old scrape-until archives are deleted",
  () =>
    Effect.gen(function*() {
      yield* Effect.promise(async () => {
        const live = join(dir, "scrape.log")
        await writeFile(live, "a scrape that did not end\n")
        const at = new Date(Date.UTC(2026, 11, 4, 12, 30, 5))
        await utimes(live, at, at)
        await writeFile(join(dir, "scrape-until-2026-12-04T10-26-00Z.log"), "an old scrape\n")
        await writeFile(join(dir, "scrape-until-2026-12-04T09-26-00Z-interrupted.log"), "an old stopped scrape\n")
      })
      const { files } = yield* logged(Effect.logInfo("the first run"))
      expect(files).toEqual([
        "run-until-1970-01-01T00-00-00Z.log",
        "run-until-2026-12-04T12-30-05Z-interrupted.log"
      ])
      expect((yield* Effect.promise(() => readFile(runs, "utf8"))).split("\n").slice(0, 2)).toEqual([
        "--- ? → 2026-12-04 12:30Z  DID NOT END",
        "last log  a scrape that did not end"
      ])
    })
)

effectTest(
  "a runs.log that cannot be written stops neither the run nor the archiving of a leftover run.log; it is said, and both blocks still reach stdout and the run's log",
  () =>
    Effect.gen(function*() {
      yield* Effect.promise(async () => {
        await mkdir(runs) // a directory where runs.log should be: every append fails
        await writeFile(join(dir, RunLog.LIVE_LOG), "a run that did not end\n")
      })
      const { stdout, files } = yield* logged(Effect.logInfo("the next run"))
      expect(files.some((name) => name.endsWith("-interrupted.log"))).toBe(true)
      expect(having(stdout, "the next run")).toHaveLength(1)
      expect(having(stdout, "runs.log: could not append")).toHaveLength(2)
      // the blocks, logged all the same
      expect(having(stdout, "--- ? → ")).toHaveLength(1)
      expect(having(stdout, "last log  a run that did not end")).toHaveLength(1)
      const BLOCK = "--- 1970-01-01 00:00Z → 00:00Z  PASS 0s  not published"
      expect(having(stdout, BLOCK)).toHaveLength(1)
      const log = files.find((name) => !name.endsWith("-interrupted.log"))!
      expect(yield* read(log)).toContain(BLOCK)
    })
)

effectTest("runs.log is only appended to: each run adds its block after the ones before", () =>
  Effect.gen(function*() {
    yield* Effect.promise(() => writeFile(runs, "an earlier block\n"))
    yield* logged(Effect.logInfo("a run"))
    yield* logged(Effect.logInfo("another run"))
    const BLOCK = "--- 1970-01-01 00:00Z → 00:00Z  PASS 0s  not published"
    expect(memoryless(yield* Effect.promise(() => readFile(runs, "utf8")))).toEqual([
      "an earlier block",
      BLOCK,
      "memory …",
      BLOCK,
      "memory …",
      ""
    ])
  }))

effectTest("the Goodreads user is redacted on stdout and in the log file", () =>
  Effect.gen(function*() {
    const { stdout, files } = yield* logged(
      Effect.logWarning("timeout (https://www.goodreads.com/review/list/1234567?page=2)"),
      ["1234567"]
    )
    const file = yield* read(files[0]!)
    expect(file).toContain("/review/list/[redacted]?page=2")
    expect(file).not.toContain("1234567")
    expect(stdout.join("\n")).not.toContain("1234567")
  }))
