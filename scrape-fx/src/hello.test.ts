import { expect } from "bun:test"
import { Effect, Fiber, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { hello } from "./hello.ts"

effectTest("hello finishes once the test clock passes its sleep", () =>
  Effect.gen(function*() {
    const fiber = yield* Effect.forkChild(hello)
    yield* TestClock.adjust("1 second")
    expect(yield* Fiber.join(fiber)).toBe("done")
  }))

effectTest("a cron schedule fires at minute 4 of every second hour", () =>
  Effect.gen(function*() {
    const fired: Array<string> = []
    const tick = Effect.gen(function*() {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
      fired.push(new Date(now).toISOString().slice(11, 16))
    })
    yield* Effect.forkChild(
      Effect.schedule(tick, Schedule.cron("4 */2 * * *", "UTC"))
    )
    yield* TestClock.adjust("6 hours")
    expect(fired).toEqual(["00:04", "02:04", "04:04"])
  }))
