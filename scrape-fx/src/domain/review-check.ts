// Copied from apps/scrape/src/review/scrape.ts, without fetchReviewPages (now
// ../review-pages.ts, in Effect). `keyof BookPage` is spelled out until the
// book page parser (apps/scrape/src/book/parse.ts) is copied.
import { ScrapeFailure } from "./failure.ts"
import type { Item, ListItem } from "./goodreads.ts"
import type { ReviewPage } from "./review-parse.ts"
import { readsOf } from "./timeline.ts"

/** The fields of `BookPage` (apps/scrape/src/book/parse.ts). */
type BookPageKeys = "workId" | "bookDescription" | "authorName" | "updatedAt"

/** An entry once its review page is read: no book page fields yet. */
export type Reviewed = Omit<Item, BookPageKeys | "userUpdatedAt">

/** A book's review page. */
export function reviewPageUrl(id: string): string {
  return `https://www.goodreads.com/review/show/${id}`
}

/**
 * Adds each book's reads, review and timeline, once every review page's
 * exclusive shelf equals its list page's; otherwise `shelf-mismatch`,
 * listing every book that differs. A finish dated in no known format is
 * `parse-failure`, naming its review page. `reviews` is in the order of
 * `items`.
 */
export function withProgress(
  items: ReadonlyArray<ListItem>,
  reviews: ReadonlyArray<ReviewPage>
): Array<Reviewed> {
  const mismatches = items.flatMap((item, i) => {
    const review = reviews[i]!
    return review.shelf === item.userShelf
      ? []
      : [
        `book ${item.bookId} (review ${item.id}) is ${item.userShelf} on the list page, ${review.shelf} on its review page`
      ]
  })
  if (mismatches.length > 0) {
    throw new ScrapeFailure({
      step: "checks",
      mode: "shelf-mismatch",
      detail: mismatches.join("; ")
    })
  }
  return items.map((item, i) => {
    const { userReview, timeline } = reviews[i]!
    const { reads, unknownDates } = readsOf(timeline)
    if (unknownDates.length > 0) {
      throw new ScrapeFailure({
        step: "checks",
        mode: "parse-failure",
        detail: `review page ${item.id}: a "Finished Reading" date is not a day, a month or a year: ${
          unknownDates.map((date) => JSON.stringify(date)).join(", ")
        }`,
        url: reviewPageUrl(item.id)
      })
    }
    return { ...item, ...reads, userReview, timeline }
  })
}
