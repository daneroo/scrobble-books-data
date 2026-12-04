import { Context, Effect, Layer } from "effect"
import { ScrapeError } from "./errors.ts"

/** The one way pages are read: a URL, its body. */
export class PageSource extends Context.Service<PageSource, {
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/PageSource") {
  /**
   * Pages from a `fetch`-like transport: only a 200 is a page. Headers and
   * body are read in one cancellable call, so interrupting `get` (a timeout)
   * aborts the transport's signal at either stage. It starts no timer itself:
   * the deadline is the caller's (`config.ts`, `requestTimeout`).
   */
  static readonly fromFetch = (send: (url: string, init: RequestInit) => Promise<Response>) =>
    Layer.succeed(
      PageSource,
      PageSource.of({
        get: Effect.fn("PageSource.get")(function*(url: string) {
          const failed = (mode: string, detail: string) => new ScrapeError({ step: "pages", mode, detail, url })
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await send(url, { signal })
              if (response.status !== 200) throw failed("http-error", `status ${response.status}`)
              return await response.text()
            },
            catch: (e) => e instanceof ScrapeError ? e : failed("network-error", String(e))
          })
        })
      })
    )
}
