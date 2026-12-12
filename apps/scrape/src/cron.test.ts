import { expect } from "bun:test"
import { Clock, Cron, Duration, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { cron } from "./main.ts"

// The cron (`main.ts`) with a scripted run in place of a real one, on the
// test clock: when runs start, and what a stop does.

/** Minute 4 of every hour, UTC: production's schedule (compose.yaml). */
const HOURLY = Cron.parseUnsafe("4 * * * *", "UTC")

/** The test clock's start: 10:30 UTC. */
const START = Date.parse("2026-12-11T10:30:00Z")

/** `11:04`: a time of day, UTC. */
const hhmm = (millis: number) => new Date(millis).toISOString().slice(11, 16)

/**
 * A run that takes `takes[n]` (by default 10 minutes) on its nth start,
 * failing after it if `fails` has n, dying (a defect) if `dies` has n; it records when each run starts, and
 * when one is stopped.
 */
const scriptedRun = (
  { takes = [], fails = [], dies = [] }: {
    takes?: ReadonlyArray<Duration.Input>
    fails?: ReadonlyArray<number>
    dies?: ReadonlyArray<number>
  } = {}
) => {
  const starts: Array<string> = []
  const stops: Array<string> = []
  const run = Effect.gen(function*() {
    const n = starts.length
    starts.push(hhmm(yield* Clock.currentTimeMillis))
    yield* Effect.sleep(takes[n] ?? "10 minutes")
    yield* (fails.includes(n) ? Effect.fail("the run failed") : Effect.void)
    yield* (dies.includes(n) ? Effect.die(new Error("a bug")) : Effect.void)
  }).pipe(
    Effect.onInterrupt(() => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => stops.push(hhmm(now)))))
  )
  return { run, starts, stops }
}

/** The cron on `run`, from 10:30 UTC, forked. */
const started = <E>(run: Effect.Effect<void, E>) =>
  Effect.gen(function*() {
    yield* TestClock.setTime(START)
    return yield* cron(HOURLY, run).pipe(Effect.forkChild)
  })

/** The test clock moved on to `time` (`HH:MM`, the same day, UTC). */
const until = (time: string) =>
  Effect.flatMap(
    Clock.currentTimeMillis,
    (now) => TestClock.adjust(Duration.millis(Date.parse(`2026-12-11T${time}:00Z`) - now))
  )

effectTest("a run at each fire time; none at start, nor before the first fire time", () =>
  Effect.gen(function*() {
    const { run, starts } = scriptedRun()
    yield* started(run)
    yield* until("11:03")
    expect(starts).toEqual([])
    yield* until("13:30")
    expect(starts).toEqual(["11:04", "12:04", "13:04"])
  }))

effectTest(
  "a run still going at a fire time skips it: the next run is at the first fire time after it ends",
  () =>
    Effect.gen(function*() {
      const { run, starts } = scriptedRun({ takes: ["70 minutes"] })
      yield* started(run)
      yield* until("13:30")
      // the first run ends at 12:14: 12:04 is skipped
      expect(starts).toEqual(["11:04", "13:04"])
    })
)

effectTest("a failed run is set aside: the next fire time still runs", () =>
  Effect.gen(function*() {
    const { run, starts } = scriptedRun({ fails: [0] })
    const fiber = yield* started(run)
    yield* until("12:30")
    expect(starts).toEqual(["11:04", "12:04"])
    expect(fiber.pollUnsafe()).toBeUndefined()
  }))

effectTest("a run that dies (a defect) is set aside too: the next fire time still runs", () =>
  Effect.gen(function*() {
    const { run, starts } = scriptedRun({ dies: [0] })
    const fiber = yield* started(run)
    yield* until("12:30")
    expect(starts).toEqual(["11:04", "12:04"])
    expect(fiber.pollUnsafe()).toBeUndefined()
  }))

effectTest("a stop between runs ends the cron at once, stopping nothing", () =>
  Effect.gen(function*() {
    const { run, starts, stops } = scriptedRun()
    const fiber = yield* started(run)
    yield* until("11:30")
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.hasInterrupts(exit)).toBe(true)
    yield* until("13:30")
    expect(starts).toEqual(["11:04"])
    expect(stops).toEqual([])
  }))

effectTest("a stop during a run stops the run, then ends the cron: no run after it", () =>
  Effect.gen(function*() {
    const { run, starts, stops } = scriptedRun()
    const fiber = yield* started(run)
    yield* until("11:10")
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(stops).toEqual(["11:10"])
    yield* until("13:30")
    expect(starts).toEqual(["11:04"])
  }))
