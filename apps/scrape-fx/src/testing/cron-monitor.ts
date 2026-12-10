// A stand-in for `bun run monitor` in the cron's SIGTERM test
// (`cron.test.ts`): says it ran, with its args, and exits 0.
process.stdout.write(`monitor: ${process.argv.slice(2).join(" ")}\n`)
