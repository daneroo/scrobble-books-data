import { BunServices } from "@effect/platform-bun"
import { afterEach, beforeEach, expect } from "bun:test"
import { ConfigProvider, Effect, Layer } from "effect"
import { TestConsole } from "effect/testing"
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import * as RunLog from "./run-log.ts"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-logs-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/**
 * `body` with the run log in `dir`, `env` as the config; then what stdout
 * got, and the files in `dir`.
 */
const logged = <A, E>(
  body: Effect.Effect<A, E>,
  secrets: ReadonlyArray<string> = [],
  env: Record<string, string> = {}
) =>
  Effect.gen(function*() {
    yield* body.pipe(Effect.provide(RunLog.layer({ dir, secrets })))
    const stdout = (yield* TestConsole.logLines).map(String)
    const files = (yield* Effect.promise(() => readdir(dir))).sort()
    return { stdout, files }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(TestConsole.layer, BunServices.layer, ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
    )
  )

/** `count` earlier logs in `dir`, an hour apart, the oldest first: `scrape-until-old-000.log`… */
const earlierLogs = (count: number) =>
  Effect.promise(async () => {
    for (let i = 0; i < count; i++) {
      const name = join(dir, `scrape-until-old-${String(i).padStart(3, "0")}.log`)
      await writeFile(name, `run ${i}\n`)
      const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000)
      await utimes(name, at, at)
    }
  })

const read = (name: string) => Effect.promise(() => readFile(join(dir, name), "utf8"))

effectTest(
  "stdout gets the lines from Info up; the log file every line, Debug included; at the end it is renamed with the end time and said",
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
      expect(files).toEqual(["scrape-until-1970-01-01T00-00-00Z.log"])
      const lines = (yield* read(files[0]!)).trimEnd().split("\n")
      expect(lines).toHaveLength(4)
      expect(lines[0]).toContain("level=INFO")
      expect(lines[0]).toContain("message=\"review 372/1457 5.8/s\"")
      expect(lines[0]).toContain("run=0ms")
      expect(lines[1]).toContain("level=DEBUG")
      expect(lines[1]).toContain("ok in 612 ms")
      expect(lines[2]).toContain("level=WARN")
      expect(lines[3]).toContain("level=ERROR")
      // stdout: the same lines but the Debug one, then where the log is
      expect(stdout).toHaveLength(4)
      expect(stdout.some((line) => line.includes("level=DEBUG"))).toBe(false)
      expect(stdout.slice(0, 3)).toEqual([lines[0]!, lines[2]!, lines[3]!])
      expect(stdout[3]).toContain(`log: ${join(dir, files[0]!)}`)
    })
)

effectTest("only the last 100 logs are kept by default: the oldest go when a run ends", () =>
  Effect.gen(function*() {
    yield* earlierLogs(105)
    const { files } = yield* logged(Effect.logInfo("a run"))
    expect(files).toHaveLength(100)
    expect(files).toContain("scrape-until-1970-01-01T00-00-00Z.log")
    // 106 logs: the 6 oldest are gone
    const kept = files.filter((name) => name.startsWith("scrape-until-old-"))
    expect(kept).toHaveLength(99)
    expect(kept[0]).toBe("scrape-until-old-006.log")
  }))

effectTest("SCRAPE_LOGS_KEPT sets how many logs are kept", () =>
  Effect.gen(function*() {
    yield* earlierLogs(5)
    const { files } = yield* logged(Effect.logInfo("a run"), [], { SCRAPE_LOGS_KEPT: "3" })
    expect(files).toEqual([
      "scrape-until-1970-01-01T00-00-00Z.log",
      "scrape-until-old-003.log",
      "scrape-until-old-004.log"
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
        "scrape-until-1970-01-01T00-00-00Z.log",
        "scrape-until-2026-12-04T12-30-05Z-interrupted.log"
      ])
      expect(yield* read("scrape-until-2026-12-04T12-30-05Z-interrupted.log")).toBe("a run that did not end\n")
      expect(stdout[0]).toContain("log: archived a run that did not end")
      expect(yield* read(files[0]!)).toContain("log: archived a run that did not end")
    })
)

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
