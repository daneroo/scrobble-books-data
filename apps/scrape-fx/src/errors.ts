import { Effect, Schema } from "effect"
import { ScrapeFailure } from "./domain/failure.ts"

/**
 * Any failure of a run: where (`step`), what kind (`mode`), what was seen;
 * for a 429 or 503, the wait its `Retry-After` asked for (`retryAfter`).
 */
export class ScrapeError extends Schema.TaggedError<ScrapeError>()("ScrapeError", {
  step: Schema.String,
  mode: Schema.String,
  detail: Schema.String,
  url: Schema.optional(Schema.String),
  retryAfter: Schema.optional(Schema.Duration)
}) {
  /** One line, as an uncaught failure is reported: step, mode, detail, the page. */
  override get message() {
    return `${this.step} ${this.mode}: ${this.detail}${this.url === undefined ? "" : ` (${this.url})`}`
  }
}

/** Runs pure domain code (a parser, a check); its `ScrapeFailure` becomes a `ScrapeError`. */
export const domain = <A>(step: ScrapeFailure["step"], run: () => A): Effect.Effect<A, ScrapeError> =>
  Effect.try({
    try: run,
    catch: (e) =>
      e instanceof ScrapeFailure
        ? new ScrapeError({
          step: e.step,
          mode: e.mode,
          detail: e.detail,
          ...(e.url === undefined ? {} : { url: e.url })
        })
        : new ScrapeError({ step, mode: "error", detail: String(e) })
  })
