import { Effect } from "effect"
import * as config from "./config.ts"
import { parseBookPage } from "./domain/book-parse.ts"
import type { ListItem } from "./domain/goodreads.ts"
import { domain } from "./errors.ts"
import { fetchPage } from "./page-source.ts"

/**
 * Every book's page, at its title link (`bookURL`, no redirect), one request
 * each, `config.concurrency` at a time, each within `config.requestTimeout`,
 * parsed. The result is in the order of `items`.
 */
export const fetchBookPages = Effect.fn("fetchBookPages")(function*(items: ReadonlyArray<ListItem>) {
  const concurrency = yield* config.concurrency
  const timeout = yield* config.requestTimeout
  return yield* Effect.forEach(
    items,
    ({ bookId, bookURL }) =>
      fetchPage(bookURL, timeout).pipe(
        Effect.flatMap((body) => domain("book-pages", () => parseBookPage(body, bookId, bookURL)))
      ),
    { concurrency }
  )
})
