import { Effect } from "effect"
import { checkCompleteness, listPageUrl, MAX_PAGES, PER_PAGE, sum } from "./domain/list-check.ts"
import { type ListPage, parseListPage } from "./domain/list-parse.ts"
import { domain, ScrapeError } from "./errors.ts"
import { stage } from "./monitoring.ts"
import { RequestPolicy } from "./request-policy.ts"

/** One list page, fetched through the run's `RequestPolicy`, and parsed. */
const listPage = Effect.fn("listPage")(function*(user: string, page: number) {
  const url = listPageUrl(user, page)
  const body = yield* (yield* RequestPolicy).get(url)
  return yield* domain("list-pages", () => parseListPage(body, page, url))
})

/**
 * Every list page: page 1, then as many as its sidebar counts (÷ 100, rounded
 * up), all handed at once to the `RequestPolicy`, which bounds how many run
 * and how fast they start; then the completeness checks.
 */
export const fetchListPages = Effect.fn("fetchListPages")(function*(user: string) {
  const first = yield* listPage(user, 1)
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
  yield* Effect.logInfo(`list: page 1 counts ${total} books, ${pages} pages`)
  const rest = yield* stage("list", Array.from({ length: pages - 1 }, (_, i) => i + 2), (page) => listPage(user, page))
  const all: Array<ListPage> = [first, ...rest]
  const completeness = yield* domain("checks", () => checkCompleteness(all))
  return { pages: all, completeness }
})
