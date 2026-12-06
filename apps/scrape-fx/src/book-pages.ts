import { Effect } from "effect"
import { parseBookPage } from "./domain/book-parse.ts"
import type { ListItem } from "./domain/goodreads.ts"
import { domain } from "./errors.ts"
import { stage } from "./monitoring.ts"
import { RequestPolicy } from "./request-policy.ts"

/**
 * Every book's page, at its title link (`bookURL`, no redirect), one request
 * each through the run's `RequestPolicy` (which bounds how many run and how
 * fast they start), parsed. The result is in the order of `items`.
 */
export const fetchBookPages = Effect.fn("fetchBookPages")(function*(items: ReadonlyArray<ListItem>) {
  const requests = yield* RequestPolicy
  return yield* stage(
    "book",
    items,
    ({ bookId, bookURL }) =>
      requests.get(bookURL).pipe(
        Effect.flatMap((body) => domain("book-pages", () => parseBookPage(body, bookId, bookURL)))
      )
  )
})
