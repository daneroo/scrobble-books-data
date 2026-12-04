import { BunRuntime } from "@effect/platform-bun"
import { Effect } from "effect"

// The setup check: an Effect program run by BunRuntime.runMain, which
// interrupts it on SIGINT or SIGTERM.
export const hello = Effect.gen(function*() {
  yield* Effect.log("hello from scrape-fx")
  yield* Effect.sleep("1 second")
  return "done"
})

if (import.meta.main) {
  BunRuntime.runMain(
    hello.pipe(Effect.onInterrupt(() => Effect.log("interrupted")))
  )
}
