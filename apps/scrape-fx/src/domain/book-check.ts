// Copied from old-scraper:apps/scrape/src/book/scrape.ts, without fetchBookPages (now
// ../book-pages.ts, in Effect).
import type { BookPage } from "./book-parse.ts"
import { ScrapeFailure } from "./failure.ts"
import type { Item } from "./goodreads.ts"
import { type Reviewed, reviewPageUrl } from "./review-check.ts"
import { latestOwnDay } from "./timeline.ts"

/**
 * Adds each book's work, `userUpdatedAt`, description and author, in the
 * schema's order: the work, `userUpdatedAt` and the reads before the
 * review, the description and author before the timeline. `userUpdatedAt`
 * is the book page's `updatedAt`, or else the latest day of the entry's own
 * timeline rows; with neither, `parse-failure`. `books` is in the order of
 * `items`.
 */
export function withBookFields(
  items: ReadonlyArray<Reviewed>,
  books: ReadonlyArray<BookPage>
): Array<Item> {
  return items.map((reviewed, i) => {
    const {
      userReadCount,
      userFirstReadAt,
      userLastReadAt,
      userReview,
      timeline,
      ...item
    } = reviewed
    const { workId, updatedAt, bookDescription, authorName } = books[i]!
    const userUpdatedAt = updatedAt ?? latestOwnDay(timeline)
    if (userUpdatedAt === undefined) {
      throw new ScrapeFailure({
        step: "checks",
        mode: "parse-failure",
        detail: `review page ${item.id}: no updatedAt on its book page, and no day in its own timeline rows`,
        url: reviewPageUrl(item.id)
      })
    }
    return {
      ...item,
      workId,
      userUpdatedAt,
      userReadCount,
      userFirstReadAt,
      userLastReadAt,
      userReview,
      bookDescription,
      authorName,
      timeline
    }
  })
}
