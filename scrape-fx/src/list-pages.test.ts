import { expect, test } from "bun:test"
import { Effect } from "effect"
import { fetchListPages } from "./list-pages.ts"
import { PageSource } from "./page-source.ts"
import { fakeGoodreads, FIXTURE_USER, REAL_COUNTS, realList } from "./testing/fake-goodreads.ts"

const run = (list = realList()) => {
  const fake = fakeGoodreads(list)
  const result = fetchListPages(FIXTURE_USER, 3).pipe(
    Effect.provide(PageSource.fromFetch(fake.fetch)),
    Effect.result,
    Effect.runPromise
  )
  return { fake, result }
}

test("fetches all 15 list pages: 1450 books, the real counts", async () => {
  const { fake, result } = run()
  const out = await result
  if (out._tag !== "Success") throw new Error(String(out.failure))
  expect(out.success.completeness).toEqual({ counts: REAL_COUNTS, books: 1450, pages: 15 })
  expect([...fake.requests].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
})

test("a book listed twice fails the checks", async () => {
  const list = realList()
  list[150] = list[10]!
  const out = await run(list).result
  if (out._tag !== "Failure") throw new Error("expected a failure")
  expect(out.failure.step).toBe("checks")
  expect(["count-mismatch", "duplicate-book"]).toContain(out.failure.mode)
})
