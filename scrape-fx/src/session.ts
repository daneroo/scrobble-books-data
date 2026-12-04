import { Context, Effect, Layer, Ref } from "effect"
import { ScrapeError } from "./errors.ts"
import { savedSession, type SessionResult } from "./saved-session.ts"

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
  static readonly fromReader = (read: () => Promise<SessionResult>) =>
    Layer.effect(
      Session,
      Effect.gen(function*() {
        const reading = Effect.tryPromise({
          try: read,
          catch: (e) =>
            new ScrapeError({ step: "login", mode: "error", detail: e instanceof Error ? e.message : String(e) })
        }).pipe(
          Effect.flatMap((result) =>
            result.ok
              ? Effect.succeed({ Cookie: result.cookie, "User-Agent": result.userAgent })
              : Effect.fail(
                new ScrapeError({
                  step: result.failure.step,
                  mode: result.failure.mode,
                  detail: result.failure.detail,
                  ...(result.failure.url === undefined ? {} : { url: result.failure.url })
                })
              )
          ),
          Effect.withSpan("Session.read")
        )
        const current = yield* Ref.make(yield* reading)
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
   * The live session: the saved browser profile (`secrets/browser-profile/`),
   * read in a headless browser as the old app reads it (`saved-session.ts`).
   */
  static readonly saved = Session.fromReader(() => savedSession())
}
