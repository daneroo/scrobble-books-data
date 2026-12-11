import { Clock, ConfigProvider, Duration, Effect, Layer } from "effect"
import { ScrapeError } from "../errors.ts"
import { PageSource } from "../page-source.ts"
import { RequestPolicy } from "../request-policy.ts"
import { type Credentials, Session } from "../session.ts"
import { bookPage, countsOf, FIXTURE_USER, renderPage, reviewPage, type Row } from "./fake-goodreads.ts"

/** How the scripted Goodreads answers `url`'s `attempt`th request (from 1). */
export type Script = (url: string, attempt: number) => Effect.Effect<string, ScrapeError>

/** A page, after `ms` of (test) time. */
export const page = (ms = 0) => Effect.sleep(Duration.millis(ms)).pipe(Effect.as("<html></html>"))

/** A failure as `PageSource` names it, after `ms`. */
export const failure = (mode: string, { retryAfter, ms = 0 }: { retryAfter?: number; ms?: number } = {}) =>
  Effect.sleep(Duration.millis(ms)).pipe(Effect.andThen(Effect.fail(
    new ScrapeError({
      step: "pages",
      mode,
      detail: mode === "too-many-requests"
        ? "status 429"
        : mode === "server-error"
        ? "status 503"
        : mode === "waf-challenge"
        ? "status 202"
        : mode,
      ...(retryAfter === undefined ? {} : { retryAfter: Duration.seconds(retryAfter) })
    })
  )))

/** A request that never answers. */
export const never: Effect.Effect<string, ScrapeError> = Effect.never

/**
 * A schedule with its next run a year after any test's start, so no pause
 * meets the bound unless a test sets its own (`SCRAPE_SCHEDULE`).
 */
const FAR_SCHEDULE = "0 0 1 1 *"

/**
 * A run's `RequestPolicy` over a scripted `PageSource`, under `env` as the
 * config (no rate cap and a far schedule unless `env` sets them), with a
 * `Session` whose check is `session` (by default, signed in), or, given
 * `read`, the session `read` returns, read as a run reads the saved one
 * (`Session.fromReader`: its first read retried, each check a new read);
 * it records when each request starts, the most in flight at once, and,
 * with no `read`, when the session was checked.
 */
export const scripted = (
  script: Script,
  env: Record<string, string> = {},
  session: Effect.Effect<void, ScrapeError> = Effect.void,
  read?: Effect.Effect<Credentials, ScrapeError>
) => {
  const starts: Array<{ url: string; at: number }> = []
  const checks: Array<number> = []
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
  const checked = Clock.currentTimeMillis.pipe(Effect.flatMap((at) => Effect.sync(() => checks.push(at))))
  const sessions = read === undefined
    ? Layer.succeed(
      Session,
      Session.of({ check: checked.pipe(Effect.andThen(session)), headers: Effect.succeed({}) })
    )
    : Session.fromReader(read)
  const layer = RequestPolicy.layer.pipe(
    Layer.provide(source),
    Layer.provide(sessions),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none", SCRAPE_SCHEDULE: FAR_SCHEDULE, ...env }))
    )
  )
  return {
    layer,
    /** When each request for `url` started, in ms. */
    startsOf: (url: string) => starts.filter((start) => start.url === url).map((start) => start.at),
    /** When every request started, in order. */
    allStarts: () => starts.map((start) => start.at),
    /** Every URL requested, in order, once per request. */
    urls: () => starts.map((start) => start.url),
    maxInFlight: () => maxInFlight,
    /** When the session was checked, in ms. */
    sessionChecks: () => [...checks]
  }
}

/**
 * The fake Goodreads' pages for `list`, at once and in memory, so a whole
 * run can go on the test clock: its list pages, and every book's review
 * page and book page, as `fakeGoodreads` serves them; `undefined` for any
 * other URL.
 */
export const fakePage = (list: ReadonlyArray<Row>, url: string): string | undefined => {
  const { pathname, searchParams } = new URL(url)
  const bookId = /^\/book\/show\/(\d+)/.exec(pathname)?.[1]
  if (bookId !== undefined) {
    const row = list.find((r) => r.bookId === bookId)
    return row === undefined ? undefined : bookPage(row)
  }
  const id = /^\/review\/show\/(\d+)$/.exec(pathname)?.[1]
  if (id !== undefined) {
    const row = list.find((r) => r.id === id)
    return row === undefined ? undefined : reviewPage(row)
  }
  if (pathname !== `/review/list/${FIXTURE_USER}`) return undefined
  const number = Number(searchParams.get("page"))
  return renderPage(list.slice((number - 1) * 100, number * 100), countsOf(list), list)
}

/** `fakePage`, as a script: a 404 (`http-error`) for any other URL. */
export const fakePages = (list: ReadonlyArray<Row>): Script => (url) => {
  const body = fakePage(list, url)
  return body === undefined
    ? Effect.fail(new ScrapeError({ step: "pages", mode: "http-error", detail: "status 404", url }))
    : Effect.succeed(body)
}
