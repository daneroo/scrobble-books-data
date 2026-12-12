import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { cronCommand } from "./main.ts"

// `bun run cron`: the cron's entry point; what it does is `main.ts`'s
// `cron` (`--help`).
if (import.meta.main) {
  cronCommand.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(BunServices.layer),
    // each run logs its own failure, to stdout and its log file
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
