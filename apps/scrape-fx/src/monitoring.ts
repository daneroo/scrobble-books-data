import { Clock, Duration, Effect, Exit, Metric, Ref } from "effect"
import type { ScrapeError } from "./errors.ts"

/**
 * What a run shows while it goes and at its end, through Effect's own
 * mechanisms: log lines (`Effect.log*`, each with its log spans' times:
 * `run=…ms`, `review=…ms`), the spans of `Effect.fn`, and the metrics
 * below, read for the summary at the end. Where the lines go (stdout, the
 * run's log file) is `run-log.ts`.
 */

/** A stage's progress is logged at most this often, as the old app's stdout. */
export const PROGRESS_EVERY = Duration.seconds(10)

/** The stage a page's URL belongs to: `list`, `review` or `book`. */
export const stageOf = (url: string): string => {
  const { pathname } = new URL(url)
  return pathname.startsWith("/review/list/")
    ? "list"
    : pathname.startsWith("/review/show/")
    ? "review"
    : pathname.startsWith("/book/show/")
    ? "book"
    : "other"
}

/** Every attempt's outcome: `ok`, or the mode it failed with (`timeout`, `server-error`…). */
export const attemptOutcomes = Metric.frequency("scrape_attempts", {
  description: "attempts, by outcome: ok, or the failure's mode"
})

/** Every attempt's time, headers and body, by stage (`stage` attribute). */
export const attemptTime = Metric.summary("scrape_attempt_ms", {
  description: "one attempt's time in ms, by stage",
  maxAge: "1 day",
  maxSize: 100_000,
  quantiles: [0.5, 0.95, 0.99]
})

/** Pauses taken, every request waiting (a WAF challenge, throttling). */
export const pauses = Metric.counter("scrape_pauses", { description: "pauses taken", incremental: true })

/**
 * `attempt`, measured: its outcome and time go to the metrics, and one line
 * to the log at debug level (the log file, not stdout), as the old app's
 * per-request lines.
 */
export const measured = <A>(url: string, attempt: Effect.Effect<A, ScrapeError>) =>
  Clock.currentTimeMillis.pipe(Effect.flatMap((start) =>
    attempt.pipe(Effect.onExit((exit) =>
      Effect.gen(function*() {
        const ms = (yield* Clock.currentTimeMillis) - start
        const outcome = Exit.isSuccess(exit)
          ? "ok"
          : Exit.hasInterrupts(exit)
          ? "interrupted"
          : Exit.findErrorOption(exit).pipe((error) => error._tag === "Some" ? error.value.mode : "defect")
        yield* Metric.update(attemptOutcomes, outcome)
        yield* Metric.update(Metric.withAttributes(attemptTime, { stage: stageOf(url) }), ms)
        yield* Effect.logDebug(`GET ${url}: ${outcome} in ${ms} ms`)
      })
    ))
  ))

/**
 * `fetch` on every item at once (the request policy bounds how many run and
 * how fast they start), in the order of `items`, as stage `name`: its
 * start, its progress at most every 10 s (done/total, the rate since the
 * last line), its end with its time; every line inside with the stage's log
 * span.
 */
export const stage = <A, B, E, R>(
  name: string,
  items: ReadonlyArray<A>,
  fetch: (item: A) => Effect.Effect<B, E, R>
) =>
  Effect.gen(function*() {
    const total = items.length
    const done = yield* Ref.make(0)
    const start = yield* Clock.currentTimeMillis
    const last = yield* Ref.make({ at: start, done: 0 })
    const perSecond = (pages: number, ms: number) => `${ms <= 0 ? "-" : (pages * 1000 / ms).toFixed(1)}/s`
    const progress = Effect.gen(function*() {
      const at = yield* Clock.currentTimeMillis
      const now = yield* Ref.get(done)
      const before = yield* Ref.getAndSet(last, { at, done: now })
      yield* Effect.logInfo(`${name} ${now}/${total} ${perSecond(now - before.done, at - before.at)}`)
    })
    yield* Effect.logInfo(`${name}: ${total} pages`)
    yield* progress.pipe(Effect.delay(PROGRESS_EVERY), Effect.forever, Effect.forkScoped)
    const results = yield* Effect.forEach(
      items,
      (item) => fetch(item).pipe(Effect.tap(() => Ref.update(done, (n) => n + 1))),
      { concurrency: "unbounded" }
    )
    const ms = (yield* Clock.currentTimeMillis) - start
    yield* Effect.logInfo(
      `${name}: ${total} pages in ${Duration.format(Duration.millis(ms))} (${perSecond(total, ms)})`
    )
    return results
  }).pipe(Effect.scoped, Effect.withLogSpan(name))

/**
 * The run's metrics, in lines: attempts by outcome, each stage's attempt
 * times (median, 95th and 99th percentile, slowest), pauses.
 */
export const summary = Effect.gen(function*() {
  const outcomes = (yield* Metric.value(attemptOutcomes)).occurrences
  const attempts = [...outcomes.values()].reduce((sum, n) => sum + n, 0)
  const lines = [
    `attempts: ${attempts}${
      attempts === 0 ? "" : ` (${[...outcomes].map(([outcome, n]) => `${outcome} ${n}`).join(", ")})`
    }`
  ]
  for (const name of ["list", "review", "book"]) {
    const time = yield* Metric.value(Metric.withAttributes(attemptTime, { stage: name }))
    if (time.count === 0) continue
    const at = (q: number) => time.quantiles.find(([quantile]) => quantile === q)?.[1]
    const ms = (value: number | undefined) => value === undefined ? "-" : `${Math.round(value)} ms`
    lines.push(
      `${name} attempts: ${time.count}, median ${ms(at(0.5))}, p95 ${ms(at(0.95))}, p99 ${ms(at(0.99))}, slowest ${
        ms(time.max)
      }`
    )
  }
  lines.push(`pauses: ${(yield* Metric.value(pauses)).count}`)
  return lines
})
