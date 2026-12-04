import { Context, Effect, Layer } from "effect"
import type { ScrapeError } from "./errors.ts"

/**
 * The Goodreads session `bun run login` saved; the scraper never signs in.
 * The request policy checks it after every pause, before any request goes
 * on, as each pass of the old app read it again after a restart.
 */
export class Session extends Context.Service<Session, {
  /**
   * Reads the saved session again; fails, naming what the home page showed
   * (`signed-out`: run `bun run login`), if it is not signed in. The live
   * layer, over the copied Playwright code, comes with the live run (#88).
   */
  readonly check: Effect.Effect<void, ScrapeError>
}>()("scrape-fx/Session") {
  /** No session to check: for saved pages and the fake Goodreads. */
  static readonly none = Layer.succeed(Session, Session.of({ check: Effect.void }))
}
