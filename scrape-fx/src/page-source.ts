import { Context, Effect, Layer } from "effect"
import { ScrapeError } from "./errors.ts"

/** The one way pages are read: a URL, its body. */
export class PageSource extends Context.Service<PageSource, {
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/PageSource") {
  /** Pages from a `fetch`-like transport: only a 200 is a page. */
  static readonly fromFetch = (send: (url: string, init: RequestInit) => Promise<Response>) =>
    Layer.succeed(
      PageSource,
      PageSource.of({
        get: Effect.fn("PageSource.get")(function*(url: string) {
          const failed = (mode: string, detail: string) => new ScrapeError({ step: "pages", mode, detail, url })
          const response = yield* Effect.tryPromise({
            try: (signal) => send(url, { signal }),
            catch: (e) => failed("network-error", String(e))
          })
          if (response.status !== 200) return yield* failed("http-error", `status ${response.status}`)
          return yield* Effect.tryPromise({
            try: () => response.text(),
            catch: (e) => failed("network-error", String(e))
          })
        })
      })
    )
}
