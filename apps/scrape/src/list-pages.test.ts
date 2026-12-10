import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { fetchListPages } from "./list-pages.ts"
import { fakeGoodreads, FIXTURE_USER, REAL_COUNTS, realList } from "./testing/fake-goodreads.ts"
import { requestsOver } from "./testing/requests.ts"

const run = (list = realList()) => {
  const fake = fakeGoodreads(list)
  const result = fetchListPages(FIXTURE_USER).pipe(
    Effect.provide(requestsOver(fake.fetch)),
    Effect.result,
    Effect.runPromise
  )
  return { fake, result }
}

test("fetches all 15 list pages: 1450 books, the real counts", async () => {
  const { fake, result } = run()
  const out = await result
  if (out._tag !== "Success") throw new Error(String(out.failure))
  expect(out.success.completeness).toEqual({ counts: REAL_COUNTS, books: 1450, pages: 15 })
  expect([...fake.requests].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
})

test("a book listed twice fails the checks", async () => {
  const list = realList()
  list[150] = list[10]!
  const out = await run(list).result
  if (out._tag !== "Failure" || out.failure._tag !== "ScrapeError") throw new Error("expected a ScrapeError")
  expect(out.failure.step).toBe("checks")
  expect(["count-mismatch", "duplicate-book"]).toContain(out.failure.mode)
})

/**
 * A transport that answers page 1 from the fake Goodreads and stalls every
 * other page, before its headers or in its body, as `fetch` does: until its
 * signal aborts. `stalled` resolves once `count` pages have reached the stall
 * (for a body: the body is being read).
 */
const stallingTransport = (stage: "headers" | "body", count: number) => {
  const fake = fakeGoodreads(realList())
  const signals: Array<AbortSignal> = []
  const stalled = Promise.withResolvers<void>()
  let reached = 0
  const reach = () => {
    reached += 1
    if (reached === count) stalled.resolve()
  }
  const send = (url: string, init: RequestInit): Promise<Response> => {
    if (new URL(url).searchParams.get("page") === "1") return fake.fetch(url, init)
    const signal = init.signal!
    signals.push(signal)
    if (stage === "headers") {
      reach()
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html><body>"))
        signal.addEventListener("abort", () => controller.error(signal.reason))
      },
      pull() {
        reach()
        return new Promise(() => {})
      }
    })
    return Promise.resolve(new Response(body, { status: 200 }))
  }
  return { send, signals, stalled: stalled.promise }
}

/**
 * Runs the list-page download on `stallingTransport`, under `env` as the
 * config's source (one attempt per request: retries are the request
 * policy's tests); checks that `inFlight` pages stall, none is cancelled
 * before `timeoutMs`, and every one is at `timeoutMs`, the run failing as a
 * timeout.
 */
const stallTest = (
  stage: "headers" | "body",
  { env, inFlight, timeoutMs }: { env: Record<string, string>; inFlight: number; timeoutMs: number }
) =>
  Effect.gen(function*() {
    // one attempt, and the next scheduled run within a minute, so no 80 s pause fits:
    // the timed-out request fails the run
    const transport = stallingTransport(stage, inFlight)
    const fiber = yield* fetchListPages(FIXTURE_USER).pipe(
      Effect.provide(requestsOver(transport.send, { SCRAPE_ATTEMPTS: "1", SCRAPE_SCHEDULE: "* * * * *", ...env })),
      Effect.flip,
      Effect.forkChild
    )
    yield* Effect.promise(() => transport.stalled)
    expect(transport.signals).toHaveLength(inFlight)
    yield* TestClock.adjust(timeoutMs - 1)
    expect(transport.signals.map((s) => s.aborted)).toEqual(Array(inFlight).fill(false))
    yield* TestClock.adjust(1)
    const error = yield* Fiber.join(fiber)
    expect(error).toMatchObject({ _tag: "ScrapeError", step: "pages", mode: "timeout" })
    expect(transport.signals.map((s) => s.aborted)).toEqual(Array(inFlight).fill(true))
  })

effectTest(
  "a stalled body is cancelled at the 15 s request timeout: its transport signal aborts",
  () => stallTest("body", { env: {}, inFlight: 3, timeoutMs: 15_000 })
)

effectTest(
  "a stalled response (no headers) is cancelled at the 15 s request timeout the same way",
  () => stallTest("headers", { env: {}, inFlight: 3, timeoutMs: 15_000 })
)

effectTest("concurrency and the request timeout come from the config", () =>
  stallTest("body", {
    env: { SCRAPE_CONCURRENCY: "2", SCRAPE_REQUEST_TIMEOUT: "5 seconds" },
    inFlight: 2,
    timeoutMs: 5_000
  }))
