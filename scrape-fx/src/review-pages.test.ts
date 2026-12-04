import { expect, test } from "bun:test"
import { Effect } from "effect"
import { fetchListPages } from "./list-pages.ts"
import { PageSource } from "./page-source.ts"
import { fetchReviewPages } from "./review-pages.ts"
import { fakeGoodreads, FIXTURE_USER, realList, reviewPage, SAVED_REVIEWS } from "./testing/fake-goodreads.ts"

/** The books on the fake Goodreads' list, read once from its list pages. */
const items = await fetchListPages(FIXTURE_USER).pipe(
  Effect.map(({ pages }) => pages.flatMap((page) => page.items)),
  Effect.provide(PageSource.fromFetch(fakeGoodreads(realList()).fetch)),
  Effect.runPromise
)

/** Every book's review page, on `fake`. */
const run = (fake: ReturnType<typeof fakeGoodreads>) =>
  fetchReviewPages(items).pipe(Effect.provide(PageSource.fromFetch(fake.fetch)), Effect.result, Effect.runPromise)

test("every book on the list gets exactly one review page request, and each parses", async () => {
  const list = realList()
  const fake = fakeGoodreads(list)
  const out = await run(fake)
  if (out._tag !== "Success") throw new Error(String(out.failure))
  expect(fake.reviewRequests).toHaveLength(1450)
  expect([...fake.reviewRequests].sort()).toEqual(list.map((row) => row.id).sort())
  expect(out.success.map((item) => [item.id, item.userShelf])).toEqual(list.map((row) => [row.id, row.shelf]))
  for (const item of out.success) expect(item.timeline.length).toBeGreaterThan(0)
})

test("a book read 3 times has userReadCount 3, first and last its first and last finish (The Diamond Age)", async () => {
  const out = await run(fakeGoodreads(realList()))
  if (out._tag !== "Success") throw new Error(String(out.failure))
  // its real "Finished Reading" rows: November 23, 2012 (PST),
  // December 9, 2019, June 27, 2025 (PDT)
  expect(out.success.find((item) => item.id === SAVED_REVIEWS.diamondAge)).toMatchObject({
    userReadCount: 3,
    userFirstReadAt: "2012-11-23T08:00:00.000Z",
    userLastReadAt: "2025-06-27T07:00:00.000Z"
  })
})

test("a review page whose shelf differs from its list row fails the run as a shelf mismatch", async () => {
  const list = realList()
  const entry = list[150]!
  const other = entry.shelf === "read" ? "to-read" : "read"
  const fake = fakeGoodreads(list, {
    review: (row) => row.id === entry.id ? new Response(reviewPage({ ...row, shelf: other })) : undefined
  })
  const out = await run(fake)
  if (out._tag !== "Failure" || out.failure._tag !== "ScrapeError") throw new Error("expected a ScrapeError")
  expect(out.failure).toMatchObject({
    step: "checks",
    mode: "shelf-mismatch",
    detail: `book ${entry.bookId} (review ${entry.id}) is ${entry.shelf} on the list page, ${other} on its review page`
  })
})

test("a review page that does not parse fails the run, naming the page", async () => {
  const list = realList()
  const entry = list[700]!
  const fake = fakeGoodreads(list, {
    review: (row) => row.id === entry.id ? new Response("<html><body><h1>No shelf</h1></body></html>") : undefined
  })
  const out = await run(fake)
  if (out._tag !== "Failure" || out.failure._tag !== "ScrapeError") throw new Error("expected a ScrapeError")
  expect(out.failure).toMatchObject({
    step: "review-pages",
    mode: "layout-change",
    url: `https://www.goodreads.com/review/show/${entry.id}`
  })
})
