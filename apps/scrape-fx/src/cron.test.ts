import { expect, test } from "bun:test"
import { Clock, ConfigProvider, type Duration, Effect, Fiber, Layer, Logger, Option } from "effect"
import { TestClock } from "effect/testing"
import { type Child, ChildRun, cron, scrapeArgs } from "./cron.ts"
import { effectTest } from "./effect-test.ts"

// `bun run cron` on the test clock, with a fake child run: each child
// (`bun run monitor before`, `bun run scrape`, `bun run monitor diff N`)
// takes the time the test gives it and exits with its code, fails to
// start, or is interrupted (the real runner then sends SIGTERM to its
// child).

/** `16:04:00`: a time of the day, UTC. */
const hms = (millis: number) => new Date(millis).toISOString().slice(11, 19)

/** What a fake child does: takes `took`, then exits `exit` (default 0); or fails to start (`fails`). */
type Plan = { readonly took: Duration.Input; readonly exit?: number; readonly fails?: boolean }

/** One child the fake ran: which, its args, its start, and its end and how. */
type Call = { child: Child; args: ReadonlyArray<string>; started: string; ended?: string; how?: string }

/**
 * The cron with `args`, started at 2026-11-16 15:30 UTC, `env` its
 * settings; the n-th scrape (n from 0) taking `took(n)` and exiting
 * `exit(n)` (or failing to start, if `scrapeFails(n)`), each monitor step doing `monitor(args)` (by default: done at
 * once, exit 0). The cron's fiber, every child it ran (`calls`), and its log
 * lines (`time LEVEL message`).
 */
const start = (
  { args = [], env = {}, took, exit = () => 0, scrapeFails = () => false, monitor = () => ({ took: 0 }) }: {
    args?: ReadonlyArray<string>
    env?: Record<string, string>
    took: (n: number) => Duration.Input
    exit?: (n: number) => number
    scrapeFails?: (n: number) => boolean
    monitor?: (args: ReadonlyArray<string>) => Plan
  }
) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(Date.parse("2026-11-16T15:30:00Z"))
    const calls: Array<Call> = []
    let scrapeCount = 0
    const now = Effect.map(Clock.currentTimeMillis, hms)
    const fake = Layer.succeed(
      ChildRun,
      ChildRun.of({
        run: (child, args) =>
          Effect.gen(function*() {
            const call: Call = { child, args, started: yield* now }
            calls.push(call)
            const n = child === "scrape" ? scrapeCount++ : 0
            const plan: Plan = child === "scrape"
              ? { took: took(n), exit: exit(n), fails: scrapeFails(n) }
              : monitor(args)
            if (plan.fails) {
              call.how = "failed to start"
              return yield* Effect.die(new Error("spawn bun ENOENT"))
            }
            yield* Effect.sleep(plan.took).pipe(
              Effect.onInterrupt(() =>
                Effect.gen(function*() {
                  call.ended = yield* now
                  call.how = "SIGTERM"
                })
              )
            )
            call.ended = yield* now
            call.how = `exit ${plan.exit ?? 0}`
            return plan.exit ?? 0
          })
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
    return { fiber, calls, lines }
  })

/** Each child run as `command: start–end how`. */
const shown = (calls: ReadonlyArray<Call>) =>
  calls.map((call) => `${[call.child, ...call.args].join(" ")}: ${call.started}–${call.ended ?? ""} ${call.how ?? ""}`)

/** The scrapes only, as `[start, end, how]`. */
const scrapes = (calls: ReadonlyArray<Call>) =>
  calls.filter((call) => call.child === "scrape").map((call) => [call.started, call.ended, call.how])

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
      const { fiber, calls, lines } = yield* start({ args, took: () => "20 minutes" })
      expect(calls).toEqual([])
      expect(lines).toEqual([
        "15:30:00 Info cron: schedule 4 0-22/2 * * * (UTC), overrun postpone; each run: bun run monitor before, bun run scrape --save-pages --concurrency 2 --rate 0.5, bun run monitor diff <its exit code>; next run 2026-11-16T16:04:00Z"
      ])
      yield* TestClock.adjust("6 hours")
      expect(scrapes(calls)).toEqual([
        ["16:04:00", "16:24:00", "exit 0"],
        ["18:04:00", "18:24:00", "exit 0"],
        ["20:04:00", "20:24:00", "exit 0"]
      ])
      expect(calls.find((call) => call.child === "scrape")!.args).toEqual([
        "--save-pages",
        "--concurrency",
        "2",
        "--rate",
        "0.5"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "a run is monitor before, the scrape, then monitor diff with the scrape's exit code, each logged at its start and end",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        args: ["--publish"],
        took: () => "20 minutes",
        exit: (n) => n === 0 ? 1 : 0,
        monitor: () => ({ took: "2 seconds" })
      })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls)).toEqual([
        "monitor before: 16:04:00–16:04:02 exit 0",
        "scrape --publish: 16:04:02–16:24:02 exit 1",
        "monitor diff 1: 16:24:02–16:24:04 exit 0",
        "monitor before: 18:04:00–18:04:02 exit 0",
        "scrape --publish: 18:04:02–18:24:02 exit 0",
        "monitor diff 0: 18:24:02–18:24:04 exit 0"
      ])
      expect(lines.slice(1, 9)).toEqual([
        "16:04:00 Info cron: monitor before started",
        "16:04:02 Info cron: monitor before ended: exit 0 after 2s",
        "16:04:02 Info cron: scrape started: bun run scrape --publish",
        "16:24:02 Warn cron: scrape ended: exit 1 after 20m",
        "16:24:02 Info cron: monitor diff 1 started",
        "16:24:04 Info cron: monitor diff 1 ended: exit 0 after 2s",
        "16:24:04 Info cron: run ended after 20m 4s; next run 2026-11-16T18:04:00Z",
        "18:04:00 Info cron: monitor before started"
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

test("cron --help describes a run's three steps, names the environment variable each flag overrides, and runs nothing", async () => {
  const help = Bun.spawn([process.execPath, "src/cron.ts", "--help"], { cwd: `${import.meta.dir}/..`, stdout: "pipe" })
  const text = (await new Response(help.stdout).text()).replace(/\s+/g, " ")
  expect(await help.exited).toBe(0)
  expect(text).toContain(
    "Each run has three steps, each a child process: bun run monitor before, then bun run scrape, then bun run monitor diff with the scrape's exit code"
  )
  expect(text).toContain("Overrides SCRAPE_CONCURRENCY; default 3.")
  expect(text).toContain("Overrides SCRAPE_RATE; default 6.")
})

effectTest(
  "overrun postpone (the default): a fire time during a run is skipped and logged; the next run is at the next fire time after it ends",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({ took: (n) => n === 0 ? "150 minutes" : "20 minutes" })
      yield* TestClock.adjust("6 hours")
      expect(scrapes(calls)).toEqual([
        ["16:04:00", "18:34:00", "exit 0"],
        ["20:04:00", "20:24:00", "exit 0"]
      ])
      expect(lines.slice(3, 9)).toEqual([
        "16:04:00 Info cron: scrape started: bun run scrape",
        "18:04:00 Warn cron: fire time 2026-11-16T18:04:00Z skipped (overrun postpone): the run started 2026-11-16T16:04:00Z is still going; next run 2026-11-16T20:04:00Z",
        "18:34:00 Info cron: scrape ended: exit 0 after 2h 30m",
        "18:34:00 Info cron: monitor diff 0 started",
        "18:34:00 Info cron: monitor diff 0 ended: exit 0 after 0",
        "18:34:00 Info cron: run ended after 2h 30m; next run 2026-11-16T20:04:00Z"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "the overrun rule covers the whole run: a fire time during monitor diff is skipped too",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        took: () => (119 * 60 + 50) * 1000,
        monitor: (args) => ({ took: args[0] === "diff" ? "30 seconds" : 0 })
      })
      yield* TestClock.adjust("5 hours")
      expect(shown(calls).slice(0, 4)).toEqual([
        "monitor before: 16:04:00–16:04:00 exit 0",
        "scrape: 16:04:00–18:03:50 exit 0",
        "monitor diff 0: 18:03:50–18:04:20 exit 0",
        "monitor before: 20:04:00–20:04:00 exit 0"
      ])
      expect(lines).toContain(
        "18:04:00 Warn cron: fire time 2026-11-16T18:04:00Z skipped (overrun postpone): the run started 2026-11-16T16:04:00Z is still going; next run 2026-11-16T20:04:00Z"
      )
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "overrun stop: at a fire time during a run, the run is stopped (SIGTERM, waited for) with no diff, logged, then the new run starts",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        env: { SCRAPE_OVERRUN: "stop" },
        took: (n) => n === 0 ? "150 minutes" : "20 minutes"
      })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls)).toEqual([
        "monitor before: 16:04:00–16:04:00 exit 0",
        "scrape: 16:04:00–18:04:00 SIGTERM",
        "monitor before: 18:04:00–18:04:00 exit 0",
        "scrape: 18:04:00–18:24:00 exit 0",
        "monitor diff 0: 18:24:00–18:24:00 exit 0"
      ])
      expect(lines.slice(4, 8)).toEqual([
        "18:04:00 Warn cron: fire time 2026-11-16T18:04:00Z (overrun stop): stopping the run started 2026-11-16T16:04:00Z, SIGTERM",
        "18:04:00 Warn cron: run stopped after 2h, during scrape: no diff",
        "18:04:00 Info cron: monitor before started",
        "18:04:00 Info cron: monitor before ended: exit 0 after 0"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "overrun stop covers the monitor steps too: a run still in monitor diff is stopped, then the new run starts",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        env: { SCRAPE_OVERRUN: "stop" },
        took: (n) => n === 0 ? (119 * 60 + 50) * 1000 : "20 minutes",
        monitor: (args) => ({ took: args[0] === "diff" ? "30 seconds" : 0 })
      })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls).slice(0, 4)).toEqual([
        "monitor before: 16:04:00–16:04:00 exit 0",
        "scrape: 16:04:00–18:03:50 exit 0",
        "monitor diff 0: 18:03:50–18:04:00 SIGTERM",
        "monitor before: 18:04:00–18:04:00 exit 0"
      ])
      expect(lines).toContain("18:04:00 Warn cron: run stopped after 2h, during monitor diff")
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "a scrape that fails to start is logged, and its run ends with no diff",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({ took: () => "20 minutes", scrapeFails: (n) => n === 0 })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls).slice(0, 4)).toEqual([
        "monitor before: 16:04:00–16:04:00 exit 0",
        "scrape: 16:04:00– failed to start",
        "monitor before: 18:04:00–18:04:00 exit 0",
        "scrape: 18:04:00–18:24:00 exit 0"
      ])
      expect(lines[4]).toStartWith("16:04:00 Error cron: scrape failed after 0: ")
      expect(lines[5]).toBe(
        "16:04:00 Warn cron: run ended after 0, no diff: the scrape gave no exit code; next run 2026-11-16T18:04:00Z"
      )
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "interrupted (what SIGTERM does), the cron stops the running child, waits for it, then stops: no diff",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({ took: () => "20 minutes" })
      yield* TestClock.adjust("35 minutes")
      yield* Fiber.interrupt(fiber)
      expect(shown(calls)).toEqual([
        "monitor before: 16:04:00–16:04:00 exit 0",
        "scrape: 16:04:00–16:05:00 SIGTERM"
      ])
      expect(lines.slice(-3)).toEqual([
        "16:05:00 Info cron: stopping: SIGTERM to the run started 2026-11-16T16:04:00Z",
        "16:05:00 Warn cron: run stopped after 1m, during scrape: no diff",
        "16:05:00 Info cron: stopped"
      ])
    })
)

effectTest(
  "a monitor step still going after 60 s is stopped (SIGTERM) and logged; the run goes on and ends normally",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        took: () => "20 minutes",
        monitor: () => ({ took: "10 minutes" })
      })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls).slice(0, 4)).toEqual([
        "monitor before: 16:04:00–16:05:00 SIGTERM",
        "scrape: 16:05:00–16:25:00 exit 0",
        "monitor diff 0: 16:25:00–16:26:00 SIGTERM",
        "monitor before: 18:04:00–18:05:00 SIGTERM"
      ])
      expect(lines.slice(1, 9)).toEqual([
        "16:04:00 Info cron: monitor before started",
        "16:05:00 Warn cron: monitor before stopped at its limit: still going after 1m (SIGTERM)",
        "16:05:00 Info cron: scrape started: bun run scrape",
        "16:25:00 Info cron: scrape ended: exit 0 after 20m",
        "16:25:00 Info cron: monitor diff 0 started",
        "16:26:00 Warn cron: monitor diff 0 stopped at its limit: still going after 1m (SIGTERM)",
        "16:26:00 Info cron: run ended after 22m; next run 2026-11-16T18:04:00Z",
        "18:04:00 Info cron: monitor before started"
      ])
      yield* Fiber.interrupt(fiber)
    })
)

effectTest(
  "a failing monitor step (a non-zero exit, or failing to start) is logged and doesn't stop the run",
  () =>
    Effect.gen(function*() {
      const { fiber, calls, lines } = yield* start({
        took: () => "20 minutes",
        monitor: (args) => args[0] === "before" ? { took: "1 second", exit: 1 } : { took: 0, fails: true }
      })
      yield* TestClock.adjust("3 hours")
      expect(shown(calls).slice(0, 4)).toEqual([
        "monitor before: 16:04:00–16:04:01 exit 1",
        "scrape: 16:04:01–16:24:01 exit 0",
        "monitor diff 0: 16:24:01– failed to start",
        "monitor before: 18:04:00–18:04:01 exit 1"
      ])
      expect(lines.slice(1, 6)).toEqual([
        "16:04:00 Info cron: monitor before started",
        "16:04:01 Warn cron: monitor before ended: exit 1 after 1s",
        "16:04:01 Info cron: scrape started: bun run scrape",
        "16:24:01 Info cron: scrape ended: exit 0 after 20m",
        "16:24:01 Info cron: monitor diff 0 started"
      ])
      expect(lines[6]).toStartWith("16:24:01 Error cron: monitor diff 0 failed after 0: ")
      expect(lines[6]).toContain("spawn bun ENOENT")
      expect(lines).toContain("16:24:01 Info cron: run ended after 20m 1s; next run 2026-11-16T18:04:00Z")
      yield* Fiber.interrupt(fiber)
    })
)

effectTest("a bad setting fails the cron at once, before any run", () =>
  Effect.gen(function*() {
    const { fiber, calls } = yield* start({ env: { SCRAPE_OVERRUN: "skip" }, took: () => "1 minute" })
    const exit = yield* Fiber.await(fiber)
    expect(exit._tag).toBe("Failure")
    yield* TestClock.adjust("3 hours")
    expect(calls).toEqual([])
  }))

test("SIGTERM to a real cron process stops its child, waits for it to end, then the cron ends: no diff", async () => {
  // the cron as `bun run cron` runs it, every second, its children tiny
  // scripts: the scrape `cron-child.ts`, the monitor `cron-monitor.ts`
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
    const order = [
      "monitor: before",
      "cron: monitor before ended: exit 0",
      "child: started",
      "child: SIGTERM",
      "child: exiting",
      "cron: run stopped after",
      "cron: stopped"
    ]
    const at = order.map((line) => out.indexOf(line))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(out).not.toContain("monitor: diff")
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
