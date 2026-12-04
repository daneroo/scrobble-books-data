import { Duration, Effect } from "effect"
import * as config from "./config.ts"
import { checkCompleteness, listPageUrl, MAX_PAGES, PER_PAGE, sum } from "./domain/list-check.ts"
import { type ListPage, parseListPage } from "./domain/list-parse.ts"
import { domain, ScrapeError } from "./errors.ts"
import { PageSource } from "./page-source.ts"

/** One list page, fetched within `timeout` (headers and body), and parsed. */
const listPage = Effect.fn("listPage")(function*(user: string, page: number, timeout: Duration.Duration) {
  const url = listPageUrl(user, page)
  const body = yield* (yield* PageSource).get(url).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new ScrapeError({
            step: "pages",
            mode: "timeout",
            detail: `no full answer in ${Duration.format(timeout)}`,
            url
          })
        )
    })
  )
  return yield* domain("list-pages", () => parseListPage(body, page, url))
})

/**
 * Every list page: page 1, then as many as its sidebar counts (÷ 100, rounded
 * up), `config.concurrency` at a time, each within `config.requestTimeout`;
 * then the completeness checks.
 */
export const fetchListPages = Effect.fn("fetchListPages")(function*(user: string) {
  const concurrency = yield* config.concurrency
  const timeout = yield* config.requestTimeout
  const first = yield* listPage(user, 1, timeout)
  const total = sum(first.counts)
  if (total === 0) {
    return yield* new ScrapeError({
      step: "list-pages",
      mode: "empty-run",
      detail: "the sidebar counts no books on any exclusive shelf"
    })
  }
  const pages = Math.ceil(total / PER_PAGE)
  if (pages > MAX_PAGES) {
    return yield* new ScrapeError({
      step: "list-pages",
      mode: "page-limit",
      detail: `the sidebar counts ${total} books: ${pages} pages, over the ceiling of ${MAX_PAGES}`
    })
  }
  const rest = yield* Effect.forEach(
    Array.from({ length: pages - 1 }, (_, i) => i + 2),
    (page) => listPage(user, page, timeout),
    { concurrency }
  )
  const all: Array<ListPage> = [first, ...rest]
  const completeness = yield* domain("checks", () => checkCompleteness(all))
  return { pages: all, completeness }
})
