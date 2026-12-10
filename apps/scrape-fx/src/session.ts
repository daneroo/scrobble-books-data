import { Clock, Context, Cron, Duration, Effect, FileSystem, Layer, Path, Ref, Schedule } from "effect"
import { Chromium, openGoodreads } from "./browser.ts"
import * as config from "./config.ts"
import { failureModeFor } from "./domain/page-state.ts"
import { ScrapeError } from "./errors.ts"
import { increment, sessionReads } from "./monitoring.ts"

/**
 * The saved session's folder, `secrets/scrape-fx/` at the repository root
 * (`/app` in Docker): `auth.json` in it, Playwright's storage state.
 */
export const SESSION_DIR = `${import.meta.dir}/../../../secrets/scrape-fx`

/** What to do when the saved session is signed out or missing. */
const SIGN_IN = "run bun run login in apps/scrape-fx/"

/**
 * The saved session in `dir` (`auth.json`, written only by `bun run login`
 * in `apps/scrape-fx/`), read in a fresh headless Chromium; never written.
 * Missing, it is signed out.
 */
export const readSavedSession = Effect.fn("readSavedSession")(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const file = (yield* Path.Path).join(dir, "auth.json")
  // only a file that is not there is missing; one that cannot be looked at
  // (no permission) is an error, read again after a pause like any other
  yield* fs.stat(file).pipe(
    Effect.catchTag("PlatformError", (e) =>
      Effect.fail(
        e.reason._tag === "NotFound"
          ? new ScrapeError({ step: "login", mode: "signed-out", detail: `no saved session (${file}): ${SIGN_IN}` })
          : new ScrapeError({ step: "login", mode: "error", detail: `saved session (${file}): ${e.reason.message}` })
      ))
  )
  return yield* Effect.scoped(Effect.gen(function*() {
    const home = yield* openGoodreads({ headless: true, sessionFile: file })
    if (home.state === "signed-out") {
      return yield* new ScrapeError({ step: "login", mode: "signed-out", detail: SIGN_IN, url: home.url })
    }
    if (home.state !== "signed-in") {
      return yield* new ScrapeError({
        step: "login",
        mode: failureModeFor(home.state),
        detail: `the home page is ${home.state}, not signed in`,
        url: home.url
      })
    }
    return { cookie: yield* home.cookie, userAgent: home.userAgent }
  })).pipe(
    Effect.catchTag(
      "BrowserError",
      (e) => Effect.fail(new ScrapeError({ step: "login", mode: "error", detail: `${e.step}: ${e.detail}` }))
    )
  )
})

/** What a signed-in read gives every request: the session's cookies, and the User-Agent to send with them. */
export type Credentials = { readonly cookie: string; readonly userAgent: string }

/**
 * The Goodreads session `bun run login` saved; the scraper never signs in.
 * Read when the run starts, before any request; the request policy checks
 * it again after every pause, as each pass of the old app read it again
 * after a restart.
 */
export class Session extends Context.Service<Session, {
  /**
   * Reads the saved session again; fails, naming what the home page showed
   * (`signed-out`: run `bun run login`), if it is not signed in. Requests
   * after it send what it read.
   */
  readonly check: Effect.Effect<void, ScrapeError>
  /** What every request sends: the session's `Cookie` and `User-Agent`. */
  readonly headers: Effect.Effect<Record<string, string>>
}>()("scrape-fx/Session") {
  /** No session: nothing to check, nothing sent; for saved pages and the fake Goodreads. */
  static readonly none = Layer.succeed(Session, Session.of({ check: Effect.void, headers: Effect.succeed({}) }))

  /**
   * The session `read` returns, read when the layer is built: a failure
   * fails the run there, before any request. `check` reads it again and
   * keeps what it read.
   */
  static readonly fromReader = <R>(read: Effect.Effect<Credentials, ScrapeError, R>) =>
    Layer.effect(
      Session,
      Effect.gen(function*() {
        // what `read` needs, kept for every check after the layer is built
        const services = yield* Effect.context<R>()
        const reading = read.pipe(
          Effect.provide(services),
          Effect.map(({ cookie, userAgent }) => ({ Cookie: cookie, "User-Agent": userAgent })),
          Effect.withSpan("Session.read")
        )
        // the first read: a failure other than signed out (a home page that
        // timed out, was challenged or unknown; the old app failed 16 runs in
        // 126 this way) is tried again after a pause, as long as the run can
        // still end before the next scheduled run; signed out fails at once
        const pauseLength = yield* config.pauseLength
        const nextRun = Cron.next(yield* config.schedule, yield* Clock.currentTimeMillis).getTime()
        const again = (error: ScrapeError) =>
          error.mode === "signed-out"
            ? Effect.succeed(false)
            : Clock.currentTimeMillis.pipe(
              Effect.map((now) => now + Duration.toMillis(pauseLength) <= nextRun),
              Effect.tap((fits) =>
                fits
                  ? Effect.logWarning(
                    `session: ${error.mode}: ${error.detail}; reading it again in ${Duration.format(pauseLength)}`
                  )
                  : Effect.void
              )
            )
        const first = yield* reading.pipe(
          Effect.tap(() => increment(sessionReads, { outcome: "ok" })),
          Effect.tapError(() => increment(sessionReads, { outcome: "failed" })),
          Effect.retry({ schedule: Schedule.spaced(pauseLength), while: again })
        )
        const current = yield* Ref.make(first)
        yield* Effect.logInfo("session: reusing the saved session")
        return Session.of({
          check: reading.pipe(
            Effect.flatMap((headers) => Ref.set(current, headers)),
            Effect.andThen(Effect.logInfo("session: checked, still signed in"))
          ),
          headers: Ref.get(current)
        })
      })
    )

  /**
   * The live session: the saved session file in `secrets/scrape-fx/`
   * (`SESSION_DIR`), read in a fresh headless Chromium (Playwright's).
   */
  static readonly saved = Session.fromReader(readSavedSession(SESSION_DIR)).pipe(Layer.provide(Chromium.playwright))
}
