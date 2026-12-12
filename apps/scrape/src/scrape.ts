import { Effect, Metric } from "effect"
import { fetchBookPages } from "./book-pages.ts"
import { withBookFields } from "./domain/book-check.ts"
import { warningLines, warningsOf } from "./domain/warnings.ts"
import { domain } from "./errors.ts"
import { fetchListPages } from "./list-pages.ts"
import { booksWritten } from "./monitoring.ts"
import { Outputs } from "./outputs.ts"
import { fetchReviewPages } from "./review-pages.ts"

/**
 * One run, after the session is read: every list page and the completeness
 * checks, every book's review page and the shelf check, every book page;
 * the records assembled (`withBookFields`), then written by `Outputs` (CUE
 * first). Fail-closed: any failure is a `ScrapeError`, and `Outputs` is
 * left as it was. On a passing run, works listed twice and "date added"
 * unlike the "Shelved" day are logged as warnings, one line each with its
 * count, and returned with their details, beside the records written
 * (`goodreads`), for change capture.
 */
export const scrape = Effect.fn("scrape")(function*(user: string) {
  const outputs = yield* Outputs
  const { pages, completeness } = yield* fetchListPages(user)
  const listItems = pages.flatMap((page) => page.items)
  const reviewed = yield* fetchReviewPages(listItems)
  const books = yield* fetchBookPages(listItems)
  const items = yield* domain("checks", () => withBookFields(reviewed, books))
  yield* outputs.write(items)
  yield* Metric.update(booksWritten, items.length)
  const warnings = yield* domain("checks", () => warningsOf(items))
  yield* Effect.forEach(warningLines(warnings), (line) => Effect.logWarning(line), { discard: true })
  return {
    goodreads: items,
    books: completeness.books,
    pages: completeness.pages,
    reviewPages: reviewed.length,
    bookPages: books.length,
    warnings
  }
})
