import { Clock, Context, Effect, Layer, Result } from "effect"
import { Headers } from "effect/http"
import { ScrapeError } from "./errors.ts"

/**
 * The one way pages are read: a URL, its body. Failures are named by their
 * `mode`; the temporary ones, which the request policy retries
 * (`request-policy.ts`), are `network-error`, `server-error` (a 5xx) and
 * `too-many-requests` (a 429), and `timeout`, which the policy names itself.
 */
export class PageSource extends Context.Service<PageSource, {
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/PageSource") {
  /**
   * Pages from a `fetch`-like transport: only a 200 is a page. Headers and
   * body are read in one cancellable call, so interrupting `get` (a timeout)
   * aborts the transport's signal at either stage. Any other status has its
   * body cancelled, unread, so the connection is released; a 429 or 503
   * carries its `Retry-After` (seconds or an HTTP date, as a wait from now).
   * It starts no timer itself: the deadline is the caller's.
   */
  static readonly fromFetch = (send: (url: string, init: RequestInit) => Promise<Response>) =>
    Layer.succeed(
      PageSource,
      PageSource.of({
        get: Effect.fn("PageSource.get")(function*(url: string) {
          const answer = yield* Effect.tryPromise({
            try: async (signal): Promise<{ status: number; body?: string; retryAfter: string | null }> => {
              const response = await send(url, { signal })
              const retryAfter = response.headers.get("retry-after")
              if (response.status === 200) return { status: 200, body: await response.text(), retryAfter }
              await response.body?.cancel()
              return { status: response.status, retryAfter }
            },
            catch: (e) => new ScrapeError({ step: "pages", mode: "network-error", detail: String(e), url })
          })
          if (answer.body !== undefined) return answer.body
          const { status } = answer
          const mode = status === 429 ? "too-many-requests" : status >= 500 ? "server-error" : "http-error"
          const header = status === 429 || status === 503 ? answer.retryAfter : null
          const parsed = header === null ? undefined : Result.getOrUndefined(Headers.parseRetryAfter(header))
          const retryAfter = parsed === undefined
            ? undefined
            : Headers.retryAfterDelay(parsed, yield* Clock.currentTimeMillis)
          return yield* new ScrapeError({
            step: "pages",
            mode,
            detail: `status ${status}${header === null ? "" : `, Retry-After ${header}`}`,
            url,
            ...(retryAfter === undefined ? {} : { retryAfter })
          })
        })
      })
    )
}
