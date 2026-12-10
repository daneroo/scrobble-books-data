import { expect, test } from "bun:test"
import { ConfigProvider, type Duration, Effect, Fiber, Layer, Logger, Option } from "effect"
import { TestClock } from "effect/testing"
import { ChildRun, cron, scrapeArgs } from "./cron.ts"
import { effectTest } from "./effect-test.ts"

// `bun run cron` on the test clock, with a fake child run: each run takes
// the time the test gives it, or is interrupted (the real runner then
// sends SIGTERM to its child).

/** `16:04:00`: a time of the day, UTC. */
const hms = (millis: number) => new Date(millis).toISOString().slice(11, 19)

/**
 * The cron with `args`, started at 2026-11-16 15:30 UTC, `env` its
 * settings, each run taking `took(n)` (n from 0): the cron's fiber, the
 * runs (args, start, end and how), and its log lines (`time LEVEL message`).
 */
const start = (
  { args = [], env = {}, took }: {
    args?: ReadonlyArray<string>
    env?: Record<string, string>
    took: (n: number) => Duration.Input
  }
) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(Date.parse("2026-11-16T15:30:00Z"))
    const runs: Array<{ args: ReadonlyArray<string>; started: string; ended?: string; how?: string }> = []
    const fake = Layer.succeed(
      ChildRun,
      ChildRun.of({
        run: (args) =>
          Effect.gen(function*() {
            const run: (typeof runs)[number] = {
              args,
              started: hms(yield* Effect.clockWith((c) => c.currentTimeMillis))
            }
            const n = runs.push(run) - 1
            yield* Effect.sleep(took(n))
            run.ended = hms(yield* Effect.clockWith((c) => c.currentTimeMillis))
            run.how = "exit 0"
            return 0
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function*() {
                runs[runs.length - 1]!.ended = hms(yield* Effect.clockWith((c) => c.currentTimeMillis))
                runs[runs.length - 1]!.how = "SIGTERM"
              })
            )
          )
      })
    )
    const lines: Array<string> = []
    const collect = Logger.make<unknown, void>(({ date, logLevel, message }) => {
      lines.push(
        `${hms(date.getTime())} ${logLevel} ${Array.isArray(message) ? message.join(" ") : String(message)}`
      )
    })
    const fiber = yield* cron(args).pipe(
      Effect.provide(Layer.mergeAll(
        fake,
        Logger.layer([collect]),
        ConfigProvider.layer(ConfigProvider.fromUnknown(env))
      )),
      Effect.forkChild
    )
    yield* Effect.yieldNow
    return { fiber, runs, lines }
  })

effectTest(
  "no run at start; a run at minute 4 of every second hour, UTC, with the options passed through",
  () =>
    Effect.gen(function*() {
      const args = scrapeArgs({
        publish: false,
        savePages: true,
        concurrency: Option.some(2),
        rate: Option.some("0.5")
      })
      const { fiber, runs, lines } = yield* start({ args, took: () => "20 minutes" })
      expect(runs).toEqual([])
      expect(lines).toEqual([
        "15:30:00 Info cron: schedule 4 0-22/2 * * * (UTC), overrun postpone: bun run scrape --save-pages --concurrency 2 --rate 0.5; next run 2026-11-16T16:04:00Z"
      ])
      yield* TestClock.adjust("6 hours")
      expect(runs.map((run) => [run.started, run.ended])).toEqual([
        ["16:04:00", "16:24:00"],
        ["18:04:00", "18:24:00"],
        ["20:04:00", "20:24:00"]
      ])
      expect(runs[0]!.args).toEqual(["--save-pages", "--concurrency", "2", "--rate", "0.5"])
      expect(lines.slice(1, 3)).toEqual([
        "16:04:00 Info cron: run started: bun run scrape --save-pages --concurrency 2 --rate 0.5",
        "16:24:00 Info cron: run ended: exit 0 after 20m; next run 2026-11-16T18:04:00Z"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

test("the child gets only the flags the cron was given: -c or --rate left out stays out, so its environment applies", () => {
  const none = { concurrency: Option.none(), rate: Option.none() }
  expect(scrapeArgs({ publish: false, savePages: false, ...none })).toEqual([])
  expect(scrapeArgs({ publish: true, savePages: false, ...none })).toEqual(["--publish"])
  expect(scrapeArgs({ publish: false, savePages: false, concurrency: Option.some(1), rate: Option.none() })).toEqual([
    "--concurrency",
    "1"
  ])
  expect(scrapeArgs({ publish: false, savePages: false, concurrency: Option.none(), rate: Option.some("none") }))
    .toEqual(["--rate", "none"])
})

test("cron --help names the environment variable each flag overrides, and runs nothing", async () => {
  const help = Bun.spawn([process.execPath, "src/cron.ts", "--help"], { cwd: `${import.meta.dir}/..`, stdout: "pipe" })
  const text = await new Response(help.stdout).text()
  expect(await help.exited).toBe(0)
  expect(text).toContain("Overrides SCRAPE_CONCURRENCY; default 3.")
  expect(text).toContain("Overrides SCRAPE_RATE; default 6.")
})

effectTest(
  "overrun postpone (the default): a fire time during a run is skipped and logged; the next run is at the next fire time after it ends",
  () =>
    Effect.gen(function*() {
      const { fiber, runs, lines } = yield* start({ took: (n) => n === 0 ? "150 minutes" : "20 minutes" })
      yield* TestClock.adjust("6 hours")
      expect(runs.map((run) => [run.started, run.ended, run.how])).toEqual([
        ["16:04:00", "18:34:00", "exit 0"],
        ["20:04:00", "20:24:00", "exit 0"]
      ])
      expect(lines.slice(1, 5)).toEqual([
        "16:04:00 Info cron: run started: bun run scrape",
        "18:04:00 Warn cron: fire time 2026-11-16T18:04:00Z skipped (overrun postpone): the run started 2026-11-16T16:04:00Z is still going; next run 2026-11-16T20:04:00Z",
        "18:34:00 Info cron: run ended: exit 0 after 2h 30m; next run 2026-11-16T20:04:00Z",
        "20:04:00 Info cron: run started: bun run scrape"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "overrun stop: at a fire time during a run, the run is stopped (SIGTERM, waited for), logged, then the new run starts",
  () =>
    Effect.gen(function*() {
      const { fiber, runs, lines } = yield* start({
        env: { SCRAPE_OVERRUN: "stop" },
        took: (n) => n === 0 ? "150 minutes" : "20 minutes"
      })
      yield* TestClock.adjust("3 hours")
      expect(runs.map((run) => [run.started, run.ended, run.how])).toEqual([
        ["16:04:00", "18:04:00", "SIGTERM"],
        ["18:04:00", "18:24:00", "exit 0"]
      ])
      expect(lines.slice(1, 6)).toEqual([
        "16:04:00 Info cron: run started: bun run scrape",
        "18:04:00 Warn cron: fire time 2026-11-16T18:04:00Z (overrun stop): stopping the run started 2026-11-16T16:04:00Z, SIGTERM",
        "18:04:00 Warn cron: run stopped after 2h",
        "18:04:00 Info cron: run started: bun run scrape",
        "18:24:00 Info cron: run ended: exit 0 after 20m; next run 2026-11-16T20:04:00Z"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "interrupted (what SIGTERM does), the cron stops the running child, waits for it, then stops",
  () =>
    Effect.gen(function*() {
      const { fiber, runs, lines } = yield* start({ took: () => "20 minutes" })
      yield* TestClock.adjust("35 minutes")
      yield* Fiber.interrupt(fiber)
      expect(runs.map((run) => [run.started, run.ended, run.how])).toEqual([["16:04:00", "16:05:00", "SIGTERM"]])
      expect(lines.slice(-3)).toEqual([
        "16:05:00 Info cron: stopping: SIGTERM to the run started 2026-11-16T16:04:00Z",
        "16:05:00 Warn cron: run stopped after 1m",
        "16:05:00 Info cron: stopped"
      ])
    })
)

effectTest("a bad setting fails the cron at once, before any run", () =>
  Effect.gen(function*() {
    const { fiber, runs } = yield* start({ env: { SCRAPE_OVERRUN: "skip" }, took: () => "1 minute" })
    const exit = yield* Fiber.await(fiber)
    expect(exit._tag).toBe("Failure")
    yield* TestClock.adjust("3 hours")
    expect(runs).toEqual([])
  }))

test("SIGTERM to a real cron process stops its child, waits for it to end, then the cron ends", async () => {
  // the cron as `bun run cron` runs it, every second, its child a tiny script
  const cron = Bun.spawn(["bun", `${import.meta.dir}/testing/cron-driver.ts`], {
    env: { ...process.env, SCRAPE_SCHEDULE: "* * * * * *", SCRAPE_OVERRUN: "postpone" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit"
  })
  let out = ""
  let pid = 0
  try {
    const reader = cron.stdout.getReader()
    const decoder = new TextDecoder()
    const read = async (until: (text: string) => boolean) => {
      while (!until(out)) {
        const { done, value } = await reader.read()
        if (done) return
        out += decoder.decode(value, { stream: true })
      }
    }
    await read((text) => text.includes("child: started"))
    pid = Number(/child: started (\d+)/.exec(out)?.[1])
    cron.kill("SIGTERM")
    // interrupted by a signal: `runMain`'s exit code 130
    expect(await cron.exited).toBe(130)
    // the rest of the output; a child left running would hold the pipe open
    await Promise.race([read(() => false), Bun.sleep(1000)])
    const order = ["child: SIGTERM", "child: exiting", "cron: run stopped after", "cron: stopped"]
    const at = order.map((line) => out.indexOf(line))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    // the child is gone
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    // a failed test leaves no process behind
    cron.kill("SIGKILL")
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already gone
      }
    }
  }
})
