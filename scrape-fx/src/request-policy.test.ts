import { expect } from "bun:test"
import { Clock, ConfigProvider, Duration, Effect, Fiber, Layer, Random, type Result } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { ScrapeError } from "./errors.ts"
import { PageSource } from "./page-source.ts"
import { RequestPolicy } from "./request-policy.ts"

/** How the scripted Goodreads answers `url`'s `attempt`th request (from 1). */
type Script = (url: string, attempt: number) => Effect.Effect<string, ScrapeError>

/** A page, after `ms` of (test) time. */
const page = (ms = 0) => Effect.sleep(Duration.millis(ms)).pipe(Effect.as("<html></html>"))

/** A failure as `PageSource` names it, after `ms`. */
const failure = (mode: string, { retryAfter, ms = 0 }: { retryAfter?: number; ms?: number } = {}) =>
  Effect.sleep(Duration.millis(ms)).pipe(Effect.andThen(Effect.fail(
    new ScrapeError({
      step: "pages",
      mode,
      detail: mode === "too-many-requests" ? "status 429" : mode === "server-error" ? "status 503" : mode,
      ...(retryAfter === undefined ? {} : { retryAfter: Duration.seconds(retryAfter) })
    })
  )))

/** A request that never answers. */
const never: Effect.Effect<string, ScrapeError> = Effect.never

/**
 * A run's `RequestPolicy` over a scripted `PageSource`, under `env` as the
 * config (no rate cap unless `env` sets one); it records when each request
 * starts, and the most in flight at once.
 */
const scripted = (script: Script, env: Record<string, string> = {}) => {
  const starts: Array<{ url: string; at: number }> = []
  let inFlight = 0
  let maxInFlight = 0
  const source = Layer.succeed(
    PageSource,
    PageSource.of({
      get: (url) =>
        Effect.gen(function*() {
          starts.push({ url, at: yield* Clock.currentTimeMillis })
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          return yield* script(url, starts.filter((start) => start.url === url).length)
        }).pipe(Effect.ensuring(Effect.sync(() => (inFlight -= 1))))
    })
  )
  const layer = RequestPolicy.layer.pipe(
    Layer.provide(source),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none", ...env })))
  )
  return {
    layer,
    /** When each request for `url` started, in ms. */
    startsOf: (url: string) => starts.filter((start) => start.url === url).map((start) => start.at),
    /** When every request started, in order. */
    allStarts: () => starts.map((start) => start.at),
    maxInFlight: () => maxInFlight
  }
}

/** Effect's `Random`, answering `values` in turn, then 0.5: a jitter of 0. */
const randoms = (...values: Array<number>) =>
  Random.Random.of({ nextDoubleUnsafe: () => values.shift() ?? 0.5, nextIntUnsafe: () => 0 })

/**
 * Runs `effect` on the scripted policy (`script`, `env`), with no jitter
 * unless `random` says otherwise.
 */
const onPolicy = <A, E>(
  { layer }: ReturnType<typeof scripted>,
  effect: Effect.Effect<A, E, RequestPolicy | TestClock.TestClock>,
  random = randoms()
) => effect.pipe(Effect.provide(layer), Effect.provideService(Random.Random, random))

/** `url` through the policy, forked; its result once the clock has moved on far enough. */
const getForked = (url: string) =>
  Effect.gen(function*() {
    const policy = yield* RequestPolicy
    return yield* policy.get(url).pipe(Effect.result, Effect.forkChild)
  })

/** Moves the test clock an hour on, then joins `fiber`. */
const settle = <A, E>(fiber: Fiber.Fiber<A, E>) => TestClock.adjust("1 hour").pipe(Effect.andThen(Fiber.join(fiber)))

const URL_A = "https://www.goodreads.com/a"
const URL_B = "https://www.goodreads.com/b"
const URL_C = "https://www.goodreads.com/c"

/** The failure a request ended with; fails the test if it succeeded. */
const failedWith = (result: Result.Result<unknown, ScrapeError>) => {
  if (result._tag !== "Failure") throw new Error("expected the request to fail")
  return result.failure
}

// ── retries: a temporary failure is retried alone, up to 6 attempts ──

effectTest("a 5xx is retried up to 6 attempts, 2, 4, 6, 8, 10 s apart; the failure after the 6th is named", () => {
  const goodreads = scripted((url) => url === URL_A ? failure("server-error") : page())
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const a = yield* getForked(URL_A)
      const b = yield* getForked(URL_B)
      const error = failedWith(yield* settle(a))
      expect(error).toMatchObject({ mode: "server-error", detail: "status 503, after 6 attempts" })
      expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000, 6_000, 12_000, 20_000, 30_000])
      // retried alone: the other request ran once
      expect((yield* Fiber.join(b))._tag).toBe("Success")
      expect(goodreads.startsOf(URL_B)).toEqual([0])
    })
  )
})

effectTest(
  "a page that never answers times out at 15 s, is retried after each backoff, then fails as timeout after 6 attempts",
  () => {
    const goodreads = scripted(() => never)
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const a = yield* getForked(URL_A)
        // each attempt: 15 s, then the backoff
        yield* TestClock.adjust(119_999)
        expect(goodreads.startsOf(URL_A)).toEqual([0, 17_000, 36_000, 57_000, 80_000, 105_000])
        expect(a.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
        const error = failedWith(yield* Fiber.join(a))
        expect(error).toMatchObject({ mode: "timeout", detail: "no full answer in 15s, after 6 attempts", url: URL_A })
      })
    )
  }
)

effectTest(
  "a 429 with Retry-After 10 s is retried every 10 s, then fails as too-many-requests after 6 attempts",
  () => {
    const goodreads = scripted(() => failure("too-many-requests", { retryAfter: 10 }))
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const error = failedWith(yield* settle(yield* getForked(URL_A)))
        expect(error).toMatchObject({ mode: "too-many-requests", detail: "status 429, after 6 attempts" })
        expect(goodreads.startsOf(URL_A)).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000])
      })
    )
  }
)

effectTest("a 429 with no Retry-After and a network error are retried at the backoff's waits", () => {
  const goodreads = scripted((url) => failure(url === URL_A ? "too-many-requests" : "network-error"))
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const a = yield* getForked(URL_A)
      const b = yield* getForked(URL_B)
      expect(failedWith(yield* settle(a)).mode).toBe("too-many-requests")
      expect(failedWith(yield* Fiber.join(b)).mode).toBe("network-error")
      expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000, 6_000, 12_000, 20_000, 30_000])
      expect(goodreads.startsOf(URL_B)).toEqual([0, 2_000, 6_000, 12_000, 20_000, 30_000])
    })
  )
})

effectTest("a 503 that clears on retry is fine", () => {
  const goodreads = scripted((_, attempt) => attempt === 1 ? failure("server-error") : page())
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      expect(yield* settle(yield* getForked(URL_A))).toMatchObject({ _tag: "Success", success: "<html></html>" })
      expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000])
    })
  )
})

effectTest("any other failure (a 4xx) ends the request at once, with no retry", () => {
  const goodreads = scripted(() => failure("http-error"))
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      expect(failedWith(yield* settle(yield* getForked(URL_A)))).toMatchObject({
        mode: "http-error",
        detail: "http-error"
      })
      expect(goodreads.startsOf(URL_A)).toEqual([0])
    })
  )
})

effectTest("the backoff varies by ±25%", () => {
  const goodreads = scripted((_, attempt) => attempt < 3 ? failure("server-error") : page())
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      yield* settle(yield* getForked(URL_A))
      // 2 s - 25% = 1.5 s; then 4 s + 12.5% = 4.5 s
      expect(goodreads.startsOf(URL_A)).toEqual([0, 1_500, 6_000])
    }),
    randoms(0, 0.75)
  )
})

effectTest("the attempts and the backoff come from the config", () => {
  const goodreads = scripted(() => failure("server-error"), { SCRAPE_ATTEMPTS: "3", SCRAPE_BACKOFF_STEP: "1 second" })
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      expect(failedWith(yield* settle(yield* getForked(URL_A))).detail).toBe("status 503, after 3 attempts")
      expect(goodreads.startsOf(URL_A)).toEqual([0, 1_000, 3_000])
    })
  )
})

// ── Retry-After: every start holds back ──

effectTest("a Retry-After shorter than the backoff waits the backoff", () => {
  const goodreads = scripted((_, attempt) => attempt === 1 ? failure("too-many-requests", { retryAfter: 0 }) : page())
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      yield* settle(yield* getForked(URL_A))
      expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000])
    })
  )
})

effectTest("a Retry-After up to 60 s is waited out", () => {
  const goodreads = scripted((_, attempt) => attempt === 1 ? failure("too-many-requests", { retryAfter: 60 }) : page())
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      expect((yield* settle(yield* getForked(URL_A)))._tag).toBe("Success")
      expect(goodreads.startsOf(URL_A)).toEqual([0, 60_000])
    })
  )
})

effectTest("a Retry-After over 60 s fails the request as throttled, with no retry", () => {
  const goodreads = scripted(() => failure("server-error", { retryAfter: 61 }))
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const error = failedWith(yield* settle(yield* getForked(URL_A)))
      expect(error).toMatchObject({ mode: "throttled", detail: "status 503: asked to wait 1m 1s, more than 1m" })
      expect(goodreads.startsOf(URL_A)).toEqual([0])
    })
  )
})

effectTest(
  "a 429's Retry-After holds back every start, including requests that had already reserved their turn",
  () => {
    // 2 starts a second: a takes its turn at 0, b at 0.5 s, c at 1 s; a's 429
    // comes at 0.1 s, while b and c wait for the turns they reserved
    const goodreads = scripted(
      (url, attempt) =>
        url === URL_A && attempt === 1 ? failure("too-many-requests", { retryAfter: 30, ms: 100 }) : page(),
      { SCRAPE_RATE: "2" }
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const policy = yield* RequestPolicy
        const all = yield* Effect.forEach([URL_A, URL_B, URL_C], (url) => policy.get(url), { concurrency: "unbounded" })
          .pipe(Effect.forkChild)
        yield* settle(all)
        expect(goodreads.startsOf(URL_A)[0]).toBe(0)
        // nothing starts until 30.1 s; then a, b and c, still 2 a second
        expect(goodreads.allStarts().slice(1).sort((x, y) => x - y)).toEqual([30_100, 30_600, 31_100])
        expect(goodreads.startsOf(URL_B)[0]).toBeGreaterThanOrEqual(30_100)
        expect(goodreads.startsOf(URL_C)[0]).toBeGreaterThanOrEqual(30_100)
      })
    )
  }
)

// ── the rate limit and concurrency ──

effectTest("requests start at most at the rate, however many could run: 2 a second", () => {
  const goodreads = scripted(() => page(10), { SCRAPE_RATE: "2", SCRAPE_CONCURRENCY: "4" })
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const policy = yield* RequestPolicy
      const urls = Array.from({ length: 6 }, (_, i) => `${URL_A}/${i}`)
      yield* settle(
        yield* Effect.forEach(urls, (url) => policy.get(url), { concurrency: "unbounded" }).pipe(Effect.forkChild)
      )
      expect(goodreads.allStarts()).toEqual([0, 500, 1_000, 1_500, 2_000, 2_500])
    })
  )
})

effectTest("at 6 starts a second (the default rate), starts are 1/6 s apart", () => {
  const goodreads = scripted(() => page(), { SCRAPE_RATE: "6" })
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const policy = yield* RequestPolicy
      const urls = Array.from({ length: 7 }, (_, i) => `${URL_A}/${i}`)
      yield* settle(
        yield* Effect.forEach(urls, (url) => policy.get(url), { concurrency: "unbounded" }).pipe(Effect.forkChild)
      )
      for (const [i, at] of goodreads.allStarts().entries()) expect(at).toBeCloseTo(i * 1000 / 6, 3)
    })
  )
})

effectTest("no more requests in flight than the concurrency: 3", () => {
  const durations = [500, 120, 80, 300, 40, 260, 90, 700, 10, 150]
  const goodreads = scripted((url) => page(durations[Number(url.split("/").pop())]))
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const policy = yield* RequestPolicy
      const urls = durations.map((_, i) => `${URL_A}/${i}`)
      yield* settle(
        yield* Effect.forEach(urls, (url) => policy.get(url), { concurrency: "unbounded" }).pipe(Effect.forkChild)
      )
      expect(goodreads.allStarts()).toHaveLength(10)
      expect(goodreads.maxInFlight()).toBe(3)
    })
  )
})

effectTest(
  "a request keeps its place while it waits out its backoff: at concurrency 1, the next starts after it",
  () => {
    const goodreads = scripted((url, attempt) => url === URL_A && attempt === 1 ? failure("server-error") : page(10), {
      SCRAPE_CONCURRENCY: "1"
    })
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const policy = yield* RequestPolicy
        yield* settle(yield* Effect.forEach([URL_A, URL_B], (url) => policy.get(url)).pipe(Effect.forkChild))
        expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000])
        expect(goodreads.startsOf(URL_B)).toEqual([2_010])
        expect(goodreads.maxInFlight()).toBe(1)
      })
    )
  }
)

// ── the config, read once ──

effectTest("a bad config value fails the run as a ConfigError before any request", () => {
  const goodreads = scripted(() => page(), { SCRAPE_ATTEMPTS: "0" })
  return Effect.gen(function*() {
    const error = yield* getForked(URL_A).pipe(Effect.provide(goodreads.layer), Effect.flip)
    expect(error._tag).toBe("ConfigError")
    expect(goodreads.allStarts()).toEqual([])
  })
})
