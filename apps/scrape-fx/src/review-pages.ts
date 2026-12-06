import { Effect } from "effect"
import type { ListItem } from "./domain/goodreads.ts"
import { reviewPageUrl, withProgress } from "./domain/review-check.ts"
import { parseReviewPage } from "./domain/review-parse.ts"
import { domain } from "./errors.ts"
import { stage } from "./monitoring.ts"
import { RequestPolicy } from "./request-policy.ts"

/**
 * Every book's review page, one request each through the run's
 * `RequestPolicy` (which bounds how many run and how fast they start),
 * parsed; then the shelf check: each review page's shelf must equal its list
 * row's (`shelf-mismatch`).
 * The result is in the order of `items`.
 */
export const fetchReviewPages = Effect.fn("fetchReviewPages")(function*(items: ReadonlyArray<ListItem>) {
  const requests = yield* RequestPolicy
  const reviews = yield* stage("review", items, ({ id }) => {
    const url = reviewPageUrl(id)
    return requests.get(url).pipe(
      Effect.flatMap((body) => domain("review-pages", () => parseReviewPage(body, id, url)))
    )
  })
  return yield* domain("checks", () => withProgress(items, reviews))
})
