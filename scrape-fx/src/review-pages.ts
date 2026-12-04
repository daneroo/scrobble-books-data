import { Effect } from "effect"
import * as config from "./config.ts"
import type { ListItem } from "./domain/goodreads.ts"
import { reviewPageUrl, withProgress } from "./domain/review-check.ts"
import { parseReviewPage } from "./domain/review-parse.ts"
import { domain } from "./errors.ts"
import { fetchPage } from "./page-source.ts"

/**
 * Every book's review page, one request each, `config.concurrency` at a
 * time, each within `config.requestTimeout`, parsed; then the shelf check:
 * each review page's shelf must equal its list row's (`shelf-mismatch`).
 * The result is in the order of `items`.
 */
export const fetchReviewPages = Effect.fn("fetchReviewPages")(function*(items: ReadonlyArray<ListItem>) {
  const concurrency = yield* config.concurrency
  const timeout = yield* config.requestTimeout
  const reviews = yield* Effect.forEach(items, ({ id }) => {
    const url = reviewPageUrl(id)
    return fetchPage(url, timeout).pipe(
      Effect.flatMap((body) => domain("review-pages", () => parseReviewPage(body, id, url)))
    )
  }, { concurrency })
  return yield* domain("checks", () => withProgress(items, reviews))
})
