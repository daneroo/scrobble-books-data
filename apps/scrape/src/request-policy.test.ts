import { expect } from "bun:test"
import { Clock, Effect, Fiber, Random, type Result } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "./effect-test.ts"
import { ScrapeError } from "./errors.ts"
import { RequestPolicy } from "./request-policy.ts"
import { failure, never, page, scripted } from "./testing/scripted.ts"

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

/**
 * The next scheduled run a minute after the start: no 80 s pause fits, so a
 * request out of attempts fails the run instead of pausing it.
 */
const NO_PAUSE = { SCRAPE_SCHEDULE: "* * * * *" }

/** The failure a request ended with; fails the test if it succeeded. */
const failedWith = (result: Result.Result<unknown, ScrapeError>) => {
  if (result._tag !== "Failure") throw new Error("expected the request to fail")
  return result.failure
}

// ── retries: a temporary failure is retried alone, up to 6 attempts ──

effectTest("a 5xx is retried up to 6 attempts, 2, 4, 6, 8, 10 s apart; the failure after the 6th is named", () => {
  const goodreads = scripted((url) => url === URL_A ? failure("server-error") : page(), NO_PAUSE)
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const a = yield* getForked(URL_A)
      const b = yield* getForked(URL_B)
      const error = failedWith(yield* settle(a))
      expect(error.mode).toBe("server-error")
      expect(error.detail).toStartWith("status 503, after 6 attempts; no pause")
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
    const goodreads = scripted(() => never, NO_PAUSE)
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
        expect(error).toMatchObject({ mode: "timeout", url: URL_A })
        expect(error.detail).toStartWith("no full answer in 15s, after 6 attempts; no pause")
      })
    )
  }
)

effectTest(
  "a 429 with Retry-After 10 s is retried every 10 s, then fails as too-many-requests after 6 attempts",
  () => {
    const goodreads = scripted(() => failure("too-many-requests", { retryAfter: 10 }), NO_PAUSE)
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const error = failedWith(yield* settle(yield* getForked(URL_A)))
        expect(error.mode).toBe("too-many-requests")
        expect(error.detail).toStartWith("status 429, after 6 attempts; no pause")
        expect(goodreads.startsOf(URL_A)).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000])
      })
    )
  }
)

effectTest("a 429 with no Retry-After and a network error are retried at the backoff's waits", () =>
  // one run each: out of attempts at the same time, the first to fail would end the other's run
  Effect.forEach(["too-many-requests", "network-error"], (mode) => {
    const goodreads = scripted(() => failure(mode), NO_PAUSE)
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        expect(failedWith(yield* settle(yield* getForked(URL_A))).mode).toBe(mode)
        const starts = goodreads.startsOf(URL_A)
        expect(starts.map((at) => at - starts[0]!)).toEqual([0, 2_000, 6_000, 12_000, 20_000, 30_000])
      })
    )
  }, { discard: true }))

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
  const goodreads = scripted(() => failure("server-error"), {
    SCRAPE_ATTEMPTS: "3",
    SCRAPE_BACKOFF_STEP: "1 second",
    ...NO_PAUSE
  })
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      expect(failedWith(yield* settle(yield* getForked(URL_A))).detail).toStartWith("status 503, after 3 attempts;")
      expect(goodreads.startsOf(URL_A)).toEqual([0, 1_000, 3_000])
    })
  )
})

effectTest(
  "a request out of attempts pauses every request for 80 s, as the old app restarted; then it starts again with fresh attempts",
  () => {
    // a fails 6 times, the last at 30 s: a pause until 110 s; its 7th, the first after the pause, passes
    const goodreads = scripted((url, attempt) => url === URL_A && attempt <= 6 ? failure("server-error") : page())
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        expect((yield* settle(yield* getForked(URL_A)))._tag).toBe("Success")
        expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000, 6_000, 12_000, 20_000, 30_000, 110_000])
        expect(goodreads.sessionChecks()).toEqual([110_000])
      })
    )
  }
)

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

// ── pauses: a WAF challenge or throttling pauses every request ──

/** Every `urls` through the policy at once; their results, once the clock has moved on an hour. */
const getAll = (urls: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const policy = yield* RequestPolicy
    return yield* settle(
      yield* Effect.forEach(urls, (url) => policy.get(url).pipe(Effect.result), { concurrency: "unbounded" }).pipe(
        Effect.forkChild
      )
    )
  })

/** The starts strictly between `from` and `to`, in ms. */
const startsBetween = (goodreads: ReturnType<typeof scripted>, from: number, to: number) =>
  goodreads.allStarts().filter((at) => at > from && at < to)

/** `page()` from `ms` on (test time), and `failure(mode)` before. */
const failsUntil = (ms: number, mode = "server-error") =>
  Clock.currentTimeMillis.pipe(Effect.flatMap((now) => now < ms ? failure(mode) : page()))

const URL_D = "https://www.goodreads.com/d"
const URL_E = "https://www.goodreads.com/e"
const URL_F = "https://www.goodreads.com/f"

effectTest(
  "a WAF challenge pauses every request for 80 s, the session is checked, then the pages not yet done go on, the challenged one included",
  () => {
    // 3 at once: a, b, c start at 0; d when a is done (50 ms); b is challenged
    // at 100 ms; e and f get their permits during the pause
    const durations: Record<string, number> = { [URL_A]: 50, [URL_C]: 200, [URL_D]: 1_000, [URL_E]: 10, [URL_F]: 10 }
    const goodreads = scripted((url, attempt) =>
      url === URL_B && attempt === 1 ? failure("waf-challenge", { ms: 100 }) : page(durations[url] ?? 10)
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B, URL_C, URL_D, URL_E, URL_F])
        expect(results.map((result) => result._tag)).toEqual(Array(6).fill("Success"))
        // nothing starts during the pause; the session is checked at its end
        expect(startsBetween(goodreads, 100, 80_100)).toEqual([])
        expect(goodreads.sessionChecks()).toEqual([80_100])
        // the pages done before it are not asked again; the challenged one is
        expect(goodreads.startsOf(URL_A)).toEqual([0])
        expect(goodreads.startsOf(URL_C)).toEqual([0])
        expect(goodreads.startsOf(URL_D)).toEqual([50])
        expect(goodreads.startsOf(URL_B)).toEqual([0, 80_100])
        expect(goodreads.startsOf(URL_E)).toEqual([80_100])
        expect(goodreads.startsOf(URL_F)).toEqual([80_100])
      })
    )
  }
)

effectTest("a challenge met during a pause joins it: one pause, one session check", () => {
  const goodreads = scripted((url, attempt) =>
    attempt === 1 && url === URL_A
      ? failure("waf-challenge", { ms: 100 })
      : attempt === 1 && url === URL_B
      ? failure("waf-challenge", { ms: 5_000 })
      : page()
  )
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const results = yield* getAll([URL_A, URL_B])
      expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
      expect(goodreads.sessionChecks()).toEqual([80_100])
      expect(goodreads.startsOf(URL_A)).toEqual([0, 80_100])
      expect(goodreads.startsOf(URL_B)).toEqual([0, 80_100])
    })
  )
})

effectTest("after a pause, a request starts again with fresh attempts: 4 failures before it, 3 after", () => {
  // d fails until 100 s: 4 attempts before the pause (0, 2, 6, 12 s), b's
  // challenge at 13 s pauses until 93 s, then d fails at 93, 95, 99 s and
  // passes at 105 s: 8 attempts in all, 6 at most on either side
  const goodreads = scripted((url, attempt) =>
    url === URL_D ? failsUntil(100_000) : attempt === 1 ? failure("waf-challenge", { ms: 13_000 }) : page()
  )
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const results = yield* getAll([URL_D, URL_B])
      expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
      expect(goodreads.sessionChecks()).toEqual([93_000])
      expect(goodreads.startsOf(URL_D)).toEqual([0, 2_000, 6_000, 12_000, 93_000, 95_000, 99_000, 105_000])
    })
  )
})

effectTest(
  "a session check that fails other than signed out (an unknown home page) is more trouble: another 80 s pause, then a new check",
  () => {
    let checks = 0
    const goodreads = scripted(
      (url, attempt) => url === URL_B && attempt === 1 ? failure("waf-challenge", { ms: 100 }) : page(1_000),
      {},
      Effect.suspend(() =>
        checks++ === 0
          ? Effect.fail(
            new ScrapeError({ step: "login", mode: "layout-change", detail: "the home page is unknown, not signed in" })
          )
          : Effect.void
      )
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B, URL_C, URL_D])
        expect(results.map((result) => result._tag)).toEqual(Array(4).fill("Success"))
        // the first check fails at the end of the first pause; the second, after another, passes
        expect(goodreads.sessionChecks()).toEqual([80_100, 160_100])
        expect(startsBetween(goodreads, 100, 160_100)).toEqual([])
        expect(goodreads.startsOf(URL_B)).toEqual([0, 160_100])
      })
    )
  }
)

effectTest(
  "a session signed out at its check after a pause fails the run with that failure; nothing more is asked",
  () => {
    const goodreads = scripted(
      (url, attempt) => url === URL_B && attempt === 1 ? failure("waf-challenge", { ms: 100 }) : page(1_000),
      {},
      Effect.fail(new ScrapeError({ step: "login", mode: "signed-out", detail: "run bun run login" }))
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B, URL_C, URL_D])
        expect(failedWith(results[1]!)).toMatchObject({ mode: "signed-out", detail: "run bun run login" })
        // d, waiting on the pause, fails with it too
        expect(failedWith(results[3]!).mode).toBe("signed-out")
        expect(goodreads.sessionChecks()).toEqual([80_100])
        expect(goodreads.urls().sort()).toEqual([URL_A, URL_B, URL_C])
      })
    )
  }
)

effectTest(
  "throttling, a Retry-After over 60 s but under 80 s: every request pauses for 80 s, the longer, then goes on",
  () => {
    const goodreads = scripted((url, attempt) =>
      url === URL_A && attempt === 1 ? failure("too-many-requests", { retryAfter: 61 }) : page()
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B])
        expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
        expect(goodreads.sessionChecks()).toEqual([80_000])
        expect(goodreads.startsOf(URL_A)).toEqual([0, 80_000])
      })
    )
  }
)

effectTest(
  "a Retry-After over the ceiling (200 s) pauses every request until the server's time, not 80 s, then the session is checked",
  () => {
    // as above, but b's answer at 100 ms is a 429 asking for 200 s: held until 200.1 s
    const durations: Record<string, number> = { [URL_A]: 50, [URL_C]: 200, [URL_D]: 1_000, [URL_E]: 10, [URL_F]: 10 }
    const goodreads = scripted((url, attempt) =>
      url === URL_B && attempt === 1
        ? failure("too-many-requests", { retryAfter: 200, ms: 100 })
        : page(durations[url] ?? 10)
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B, URL_C, URL_D, URL_E, URL_F])
        expect(results.map((result) => result._tag)).toEqual(Array(6).fill("Success"))
        expect(startsBetween(goodreads, 100, 200_100)).toEqual([])
        expect(goodreads.sessionChecks()).toEqual([200_100])
        expect(goodreads.startsOf(URL_B)).toEqual([0, 200_100])
        expect(goodreads.startsOf(URL_E)).toEqual([200_100])
        expect(goodreads.startsOf(URL_F)).toEqual([200_100])
      })
    )
  }
)

effectTest(
  "a long Retry-After whose pause cannot end before the next scheduled run fails the run with the throttling, though 80 s would fit",
  () => {
    // the next run at 00:04 UTC, 240 s after the start; a 429 at 0 asks for
    // 250 s: an 80 s pause would fit, the server's time does not
    const goodreads = scripted(
      (url, attempt) => url === URL_A && attempt === 1 ? failure("too-many-requests", { retryAfter: 250 }) : page(),
      { SCRAPE_SCHEDULE: "4 */2 * * *" }
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A])
        expect(failedWith(results[0]!)).toMatchObject({
          mode: "throttled",
          detail:
            "status 429: asked to wait 4m 10s, more than 1m; no pause: it would end at 1970-01-01T00:04:10.000Z, after the next scheduled run at 1970-01-01T00:04:00.000Z"
        })
        expect(goodreads.startsOf(URL_A)).toEqual([0])
        expect(goodreads.sessionChecks()).toEqual([])
      })
    )
  }
)

effectTest(
  "a Retry-After within the ceiling that arrives during a pause holds back every attempt, the session check included, until the server's time",
  () => {
    // a's challenge at 100 ms pauses until 80.1 s; b, in flight, answers at
    // 10 s with a 429 asking for 85 s: held until 95 s
    const goodreads = scripted((url, attempt) =>
      url === URL_A && attempt === 1
        ? failure("waf-challenge", { ms: 100 })
        : url === URL_B && attempt === 1
        ? failure("too-many-requests", { retryAfter: 85, ms: 10_000 })
        : page()
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B])
        expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
        expect(startsBetween(goodreads, 100, 95_000)).toEqual([])
        expect(goodreads.sessionChecks()).toEqual([95_000])
        expect(goodreads.startsOf(URL_A)).toEqual([0, 95_000])
        expect(goodreads.startsOf(URL_B)).toEqual([0, 95_000])
      })
    )
  }
)

effectTest(
  "a Retry-After over the ceiling that arrives during a pause joins it and holds back every attempt until the server's time",
  () => {
    // a's challenge at 100 ms pauses until 80.1 s; b answers at 10 s with a
    // 429 asking for 140 s: held until 150 s, one pause, one session check
    const goodreads = scripted((url, attempt) =>
      url === URL_A && attempt === 1
        ? failure("waf-challenge", { ms: 100 })
        : url === URL_B && attempt === 1
        ? failure("too-many-requests", { retryAfter: 140, ms: 10_000 })
        : page()
    )
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const results = yield* getAll([URL_A, URL_B])
        expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
        expect(startsBetween(goodreads, 100, 150_000)).toEqual([])
        expect(goodreads.sessionChecks()).toEqual([150_000])
        expect(goodreads.startsOf(URL_A)).toEqual([0, 150_000])
        expect(goodreads.startsOf(URL_B)).toEqual([0, 150_000])
      })
    )
  }
)

effectTest("throttling, 10 temporary failures in a row: every request pauses for 80 s, then goes on", () => {
  // a, b and c fail until 20 s: 3 failures at 0, 2 and 6 s (9), the 10th at
  // 12 s: a pause until 92 s
  const goodreads = scripted(() => failsUntil(20_000))
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const results = yield* getAll([URL_A, URL_B, URL_C])
      expect(results.map((result) => result._tag)).toEqual(Array(3).fill("Success"))
      expect(goodreads.sessionChecks()).toEqual([92_000])
      expect(startsBetween(goodreads, 12_000, 92_000)).toEqual([])
      for (const url of [URL_A, URL_B, URL_C]) expect(goodreads.startsOf(url).at(-1)).toBe(92_000)
    })
  )
})

effectTest("failures broken by a page that arrives are not in a row: 5, a page, 5, no pause", () => {
  // one at a time: a fails 5 times and passes at 30 s, then b the same
  const goodreads = scripted(
    (_, attempt) => attempt <= 5 ? failure("server-error") : page(),
    { SCRAPE_CONCURRENCY: "1" }
  )
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const results = yield* getAll([URL_A, URL_B])
      expect(results.map((result) => result._tag)).toEqual(["Success", "Success"])
      expect(goodreads.sessionChecks()).toEqual([])
      expect(goodreads.startsOf(URL_B)).toEqual([30_000, 32_000, 36_000, 42_000, 50_000, 60_000])
    })
  )
})

effectTest("throttling, more than 100 retries: every request pauses for 80 s, then goes on", () => {
  // one at a time, each page fails once, then passes 2 s later: never 2 in a
  // row; the 101st retry is the 101st page's, at 200 s
  const goodreads = scripted(
    (_, attempt) => attempt === 1 ? failure("server-error") : page(),
    { SCRAPE_CONCURRENCY: "1" }
  )
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      const results = yield* getAll(Array.from({ length: 102 }, (_, i) => `${URL_A}/${i}`))
      expect(results.every((result) => result._tag === "Success")).toBe(true)
      expect(goodreads.sessionChecks()).toEqual([280_000])
      expect(startsBetween(goodreads, 200_000, 280_000)).toEqual([])
      expect(goodreads.allStarts().filter((at) => at <= 200_000)).toHaveLength(201)
    })
  )
})

effectTest("the thresholds and the pause length come from the config", () => {
  const goodreads = scripted(() => failsUntil(10_000), {
    SCRAPE_FAILURES_IN_A_ROW: "2",
    SCRAPE_PAUSE_LENGTH: "30 seconds"
  })
  return onPolicy(
    goodreads,
    Effect.gen(function*() {
      // a fails at 0 and 2 s: 2 in a row, a pause of 30 s
      expect((yield* getAll([URL_A]))[0]!._tag).toBe("Success")
      expect(goodreads.startsOf(URL_A)).toEqual([0, 2_000, 32_000])
      expect(goodreads.sessionChecks()).toEqual([32_000])
    })
  )
})

effectTest(
  "a pause that would end after the next scheduled run is not taken: the request fails with its trouble",
  () => {
    // the next run at 00:04 UTC, 240 s after the run's start: challenges at
    // 0.1 s and 80.2 s pause until 80.1 s and 160.2 s; one at 160.3 s would
    // pause until 240.3 s
    const goodreads = scripted((_, attempt) => attempt <= 3 ? failure("waf-challenge", { ms: 100 }) : page(), {
      SCRAPE_SCHEDULE: "4 */2 * * *"
    })
    return onPolicy(
      goodreads,
      Effect.gen(function*() {
        const error = failedWith((yield* getAll([URL_A]))[0]!)
        expect(error).toMatchObject({
          mode: "waf-challenge",
          detail:
            "status 202; no pause: it would end at 1970-01-01T00:04:00.300Z, after the next scheduled run at 1970-01-01T00:04:00.000Z"
        })
        expect(goodreads.startsOf(URL_A)).toEqual([0, 80_100, 160_200])
        expect(goodreads.sessionChecks()).toEqual([80_100, 160_200])
      })
    )
  }
)
