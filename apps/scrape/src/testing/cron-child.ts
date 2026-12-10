// A stand-in for `bun run scrape` in the cron's SIGTERM test
// (`cron.test.ts`): says it started, with its pid; on SIGTERM, says so and
// exits 143 after 300 ms, so the test sees that the cron waits for it.
const say = (line: string) => process.stdout.write(`${line}\n`)
say(`child: started ${process.pid}`)
process.on("SIGTERM", () => {
  say("child: SIGTERM")
  setTimeout(() => {
    say("child: exiting")
    process.exit(143)
  }, 300)
})
setInterval(() => undefined, 60_000)
