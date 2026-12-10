import { Clock, Duration, Effect, Exit, Metric, Ref } from "effect"
import type { ScrapeError } from "./errors.ts"

/**
 * What a run shows while it goes and at its end, through Effect's own
 * mechanisms: log lines (`Effect.log*`, each with its log spans' times:
 * `run=…ms`, `review=…ms`), the spans of `Effect.fn`, and the metrics
 * below, read for the run's `runs.log` block at the end (`runs-log.ts`).
 * Where the lines go (stdout, the run's log file) is `run-log.ts`.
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
  quantiles: [0.5, 0.95]
})

/**
 * Every request's outcome (`outcome` attribute), counted once, when the
 * request policy decides it: `first try` (ok on its first attempt),
 * `retried ok` (ok after more than one), or `out of attempts` (a temporary
 * failure after its last attempt; it may go on after the pause that
 * follows, but is counted only here). A request that fails at once (a 4xx)
 * or is interrupted is none of them.
 */
export const requests = Metric.counter("scrape_requests", {
  description: "requests, by outcome: first try, retried ok, out of attempts",
  incremental: true
})

/**
 * Pauses taken, every request waiting, by cause (`cause` attribute):
 * `waf-challenge`, `throttled`, `Retry-After` (one over the ceiling),
 * `out of attempts`, or `session check` (a check after a pause failed).
 */
export const pauses = Metric.counter("scrape_pauses", { description: "pauses taken, by cause", incremental: true })

/** Time paused, in ms: every pause's waits, held back by a `Retry-After` included. */
export const pausedTime = Metric.counter("scrape_paused_ms", { description: "time paused, in ms", incremental: true })

/** `Retry-After` hold-backs: every one a 429 or 503 asked for, whatever its length. */
export const retryAfterHolds = Metric.counter("scrape_retry_after_holds", {
  description: "Retry-After hold-backs",
  incremental: true
})

/**
 * The time held back by `Retry-After`, in ms: what each one adds past the
 * holds already under way, so overlapping holds count once.
 */
export const heldTime = Metric.counter("scrape_retry_after_held_ms", {
  description: "time held back by Retry-After, in ms",
  incremental: true
})

/**
 * Each read of the saved session when the run starts, by outcome (`outcome`
 * attribute): `ok`, or `failed` (each failure read again after a pause, so
 * the failures before an `ok` are its retries).
 */
export const sessionReads = Metric.counter("scrape_session_reads", {
  description: "reads of the saved session at the run's start, by outcome: ok, failed",
  incremental: true
})

/** Each session check after a pause, by outcome (`outcome` attribute): `ok` or `failed`. */
export const sessionChecks = Metric.counter("scrape_session_checks", {
  description: "session checks after a pause, by outcome: ok, failed",
  incremental: true
})

/** The books in the `goodreads.json` the run wrote (CUE passed); 0 until it writes. */
export const booksWritten = Metric.gauge("scrape_books_written", { description: "books in the goodreads.json written" })

/**
 * The output's steps, by outcome (`outcome` attribute): `validated` (CUE
 * passed on the staged file), then `written` (renamed over the output).
 */
export const outputs = Metric.counter("scrape_outputs", {
  description: "goodreads.json's steps done: validated, written",
  incremental: true
})

/**
 * A passing scrape's publish, by outcome (`outcome` attribute): `published`,
 * `not published` (no `--publish`), or `upload failed`, with its `reason`
 * (the upload's own words) as a second attribute.
 */
export const publishes = Metric.counter("scrape_publishes", {
  description: "the publish, by outcome: published, not published, upload failed (with its reason)",
  incremental: true
})

/** How the run ended, as `run` decides it: `PASS`, `FAIL` or `STOPPED` (SIGINT or SIGTERM). */
export const runEnds = Metric.frequency("scrape_run_ends", { description: "how the run ended: PASS, FAIL or STOPPED" })

/**
 * The failure that failed the run, by its message (`ScrapeError.message`),
 * with its `mode`, and its page as the `url` attribute if it has one.
 */
export const failures = Metric.frequency("scrape_failures", { description: "the run's failure, by its message" })

/**
 * Every rejected page kept: its page (`url` attribute), the failure mode it
 * stands for (`mode`, `failureModeFor`), and the file it was kept in (`file`).
 */
export const rejectedKept = Metric.counter("scrape_rejected_kept", {
  description: "rejected pages kept, by page and file",
  incremental: true
})

/** `metric` incremented by 1, with `attributes`: a cause, an outcome. */
export const increment = (metric: Metric.Metric<number, any>, attributes: Metric.Metric.AttributeSet) =>
  Metric.update(Metric.withAttributes(metric, attributes), 1)

/** One set of attributes a metric was updated with, and its count. */
export type MetricCount = { readonly attributes: Metric.Metric.AttributeSet; readonly count: number }

/**
 * Each value of `metric`'s attributes it was updated with, with its count
 * (a counter's count; a frequency's occurrences, summed), as the run's
 * metrics stand now: for the metrics read by an attribute's value
 * (`runs-log.ts`).
 */
export const metricCounts = (metric: Metric.Metric<any, any>) =>
  Metric.snapshot.pipe(Effect.map((snapshots) =>
    snapshots.flatMap((snapshot): Array<MetricCount> => {
      if (snapshot.id !== metric.id) return []
      const attributes = snapshot.attributes ?? {}
      if (snapshot.type === "Counter") return [{ attributes, count: Number(snapshot.state.count) }]
      if (snapshot.type === "Frequency") {
        return [...snapshot.state.occurrences].map(([key, n]) => ({ attributes: { ...attributes, key }, count: n }))
      }
      return []
    })
  ))

/** The count of `metric` updated with `attribute` equal to `value`, summed. */
export const countOf = (counts: ReadonlyArray<MetricCount>, attribute: string, value: string) =>
  counts.filter((c) => c.attributes[attribute] === value).reduce((sum, c) => sum + c.count, 0)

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
