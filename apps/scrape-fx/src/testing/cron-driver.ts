import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, Layer, Logger } from "effect"
import { ChildRun, cron } from "../cron.ts"

// The cron as `bun run cron` runs it (`BunRuntime.runMain`, which
// interrupts it on SIGTERM), its children `cron-child.ts` instead of the
// scraper and `cron-monitor.ts` instead of the monitor: for the cron's
// SIGTERM test (`cron.test.ts`), with `SCRAPE_SCHEDULE` set to every second.
cron([]).pipe(
  Effect.provide(Layer.mergeAll(
    Logger.layer([Logger.consoleLogFmt]),
    ChildRun.layer({
      scrape: { command: ["bun", `${import.meta.dir}/cron-child.ts`], cwd: import.meta.dir },
      monitor: { command: ["bun", `${import.meta.dir}/cron-monitor.ts`], cwd: import.meta.dir }
    }).pipe(Layer.provide(BunServices.layer))
  )),
  BunRuntime.runMain({ disableErrorReporting: true })
)
