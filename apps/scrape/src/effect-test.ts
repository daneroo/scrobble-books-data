import { test } from "bun:test"
import { Effect, type Scope } from "effect"
import { TestClock } from "effect/testing"

const TestEnv = TestClock.layer()

// bun:test's `test` for an Effect: scoped, on the test clock
// (@effect/vitest's it.effect does not run under bun test).
export const effectTest = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>
) => test(name, () => Effect.runPromise(body().pipe(Effect.scoped, Effect.provide(TestEnv))))
