import { Clock, Context, Effect, FileSystem, Layer, Path, Result } from "effect"
import { Headers } from "effect/http"
import { classifyPage } from "./domain/classify.ts"
import { pageFileName } from "./domain/page-files.ts"
import { ScrapeError } from "./errors.ts"

/**
 * The one way pages are read: a URL, its body. Failures are named by their
 * `mode`; the temporary ones, which the request policy retries
 * (`request-policy.ts`), are `network-error`, `server-error` (a 5xx) and
 * `too-many-requests` (a 429), and `timeout`, which the policy names itself.
 * A `waf-challenge` (a 202, or a 200 that is the AWS WAF's challenge page)
 * makes the policy pause every request. Offline, a page that was not saved
 * is `not-saved`, which fails at once.
 */
export class PageSource extends Context.Service<PageSource, {
  get(url: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/PageSource") {
  /**
   * Pages from a `fetch`-like transport: only a 200 is a page, unless it is
   * the AWS WAF's challenge page (the old app's classifier, copied), which is
   * a `waf-challenge`, as is a 202. Headers and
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
          const { status, body } = answer
          if (body !== undefined && classifyPage({ url, status, html: body }) !== "waf-challenge") return body
          const mode = status === 202 || body !== undefined
            ? "waf-challenge"
            : status === 429
            ? "too-many-requests"
            : status >= 500
            ? "server-error"
            : "http-error"
          const header = status === 429 || status === 503 ? answer.retryAfter : null
          const parsed = header === null ? undefined : Result.getOrUndefined(Headers.parseRetryAfter(header))
          const retryAfter = parsed === undefined
            ? undefined
            : Headers.retryAfterDelay(parsed, yield* Clock.currentTimeMillis)
          return yield* new ScrapeError({
            step: "pages",
            mode,
            detail: `status ${status}${body === undefined ? "" : ", the WAF's challenge page"}${
              header === null ? "" : `, Retry-After ${header}`
            }`,
            url,
            ...(retryAfter === undefined ? {} : { retryAfter })
          })
        })
      })
    )

  /**
   * Pages from a saved run: the directory the old app's `--save-pages`
   * leaves (`data/scrape/pages/`), each URL read from the file the old app
   * saved it under (its `pageFileName`, copied: `list-pNN.html`,
   * `review-<id>.html`, `book-<bookId>.html`). A saved page is one the old
   * app accepted, so its body is returned as it is. A URL with no such file,
   * or with no saved-page name, fails as `not-saved`, which the request
   * policy neither retries nor pauses for; any other read failure is an
   * `error`. The old app's `rejected-*` files are never read.
   */
  static readonly saved = (dir: string) =>
    Layer.effect(
      PageSource,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const failed = (url: string, mode: string, detail: string) =>
          new ScrapeError({ step: "pages", mode, detail, url })
        return PageSource.of({
          get: Effect.fn("PageSource.get")(function*(url: string) {
            const name = yield* Effect.try({
              try: () => pageFileName(url),
              catch: (e) => failed(url, "not-saved", e instanceof Error ? e.message : String(e))
            })
            const file = paths.join(dir, name)
            return yield* fs.readFileString(file).pipe(
              Effect.catchTag("PlatformError", (e) =>
                Effect.fail(
                  e.reason._tag === "NotFound"
                    ? failed(url, "not-saved", `no saved page ${name} in ${dir}`)
                    : failed(url, "error", e.message)
                ))
            )
          })
        })
      })
    )
}
