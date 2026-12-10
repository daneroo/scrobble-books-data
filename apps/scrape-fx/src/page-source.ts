import { Clock, Context, Effect, FileSystem, Layer, Path, Result } from "effect"
import { Headers } from "effect/http"
import { classifyPage } from "./domain/classify.ts"
import { pageFileName } from "./domain/page-files.ts"
import { failureModeFor } from "./domain/page-state.ts"
import { ScrapeError } from "./errors.ts"
import { RejectedPages } from "./rejected-pages.ts"
import { Session } from "./session.ts"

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
   * a `waf-challenge`, as is a 202; with `signedIn`, only a 200 that is
   * signed in, as the old app accepts (`acceptPage`): any other is named by
   * what it shows (`signed-out`, `layout-change`…). Each request sends
   * `headers` (by default none) and follows no redirect: a 3xx is a
   * `redirect-to-sign-in`, with its `Location`. Headers and body are read in
   * one cancellable call, so interrupting `get` (a timeout) aborts the
   * transport's signal at either stage. Any other status has its body
   * cancelled, unread, so the connection is released; a 429 or 503 carries
   * its `Retry-After` (seconds or an HTTP date, as a wait from now). A
   * rejected page, a 200 that is not a usable page (a challenge, or with
   * `signedIn` any not signed in), is given to `rejected` (by default, not
   * kept) before it fails. It starts no timer itself: the deadline is the
   * caller's.
   */
  static readonly fromFetch = (
    send: (url: string, init: RequestInit) => Promise<Response>,
    { headers = Effect.succeed({}), signedIn = false, rejected = { keep: () => Effect.void } }: {
      headers?: Effect.Effect<Record<string, string>>
      signedIn?: boolean
      rejected?: Pick<RejectedPages["Service"], "keep">
    } = {}
  ) =>
    Layer.succeed(
      PageSource,
      PageSource.of({
        get: Effect.fn("PageSource.get")(function*(url: string) {
          const sent = yield* headers
          const answer = yield* Effect.tryPromise({
            try: async (signal): Promise<{
              status: number
              body?: string
              retryAfter: string | null
              location: string | null
            }> => {
              const response = await send(url, { headers: sent, redirect: "manual", signal })
              const retryAfter = response.headers.get("retry-after")
              const location = response.headers.get("location")
              if (response.status === 200) {
                return { status: 200, body: await response.text(), retryAfter, location }
              }
              await response.body?.cancel()
              return { status: response.status, retryAfter, location }
            },
            catch: (e) => new ScrapeError({ step: "pages", mode: "network-error", detail: String(e), url })
          })
          const { status, body } = answer
          const state = body === undefined ? undefined : classifyPage({ url, status, html: body })
          if (body !== undefined && state !== "waf-challenge" && (!signedIn || state === "signed-in")) return body
          if (body !== undefined) yield* rejected.keep({ url, kind: state ?? "unknown", body })
          if (body !== undefined && state !== "waf-challenge") {
            return yield* new ScrapeError({
              step: "pages",
              mode: failureModeFor(state ?? "unknown"),
              detail: `status 200, the page is ${state}, not signed in`,
              url
            })
          }
          const mode = status === 202 || body !== undefined
            ? "waf-challenge"
            : status >= 300 && status < 400
            ? "redirect-to-sign-in"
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
            }${mode === "redirect-to-sign-in" && answer.location !== null ? `, to ${answer.location}` : ""}`,
            url,
            ...(retryAfter === undefined ? {} : { retryAfter })
          })
        })
      })
    )

  /**
   * Goodreads, signed in: `fetch`, with the run's `Session` (its cookie and
   * User-Agent on every request, as it is after the last check); only a
   * signed-in 200 is a page; any other 200 is kept by `RejectedPages`.
   */
  static readonly live = Layer.unwrap(Effect.gen(function*() {
    const session = yield* Session
    const rejected = yield* RejectedPages
    return PageSource.fromFetch((url, init) => fetch(url, init), {
      headers: session.headers,
      signedIn: true,
      rejected
    })
  }))

  /**
   * The pages `PageSource` returns, each also written to `dir` under the old
   * app's saved-page name, as its `--save-pages` keeps them: so `dir` can be
   * read back by `PageSource.saved`, and its parent by `bun run reference`.
   * `dir` is emptied first, so it holds this run's pages only. A page that
   * cannot be written fails as `error`.
   */
  static readonly saving = (dir: string) =>
    Layer.effect(
      PageSource,
      Effect.gen(function*() {
        const pages = yield* PageSource
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const failed = (e: { message: string }) =>
          new ScrapeError({ step: "pages", mode: "error", detail: `saving pages: ${e.message}` })
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.mapError(failed))
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(failed))
        return PageSource.of({
          get: (url) =>
            pages.get(url).pipe(
              Effect.tap((body) =>
                Effect.try({ try: () => pageFileName(url), catch: (e) => failed({ message: String(e) }) }).pipe(
                  Effect.flatMap((name) => fs.writeFileString(paths.join(dir, name), body)),
                  Effect.mapError((e) => failed(e))
                )
              )
            )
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
