/**
 * For tests: a saved run's pages, as `--save-pages` leaves them and as the
 * reference run in `data/reference/pages/` has them, without running any
 * scraper: each page the fake Goodreads serves for `rows`, written under the
 * old app's page name (`pageFileName`), so `PageSource.saved` reads them.
 */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { listPageUrl, PER_PAGE } from "../domain/list-check.ts"
import { pageFileName } from "../domain/page-files.ts"
import { reviewPageUrl } from "../domain/review-check.ts"
import { fakeGoodreads, FIXTURE_USER, type Row } from "./fake-goodreads.ts"

/** A row's book URL, as its list row links it: `/book/show/<bookId>-<slug>`. */
export const bookURL = (row: Row) => {
  const path = /href="(\/book\/show\/[^"]+)"/.exec(row.html)?.[1]
  if (path === undefined) throw new Error(`no book link in row ${row.id}`)
  return `https://www.goodreads.com${path}`
}

/**
 * Writes into `dir` every page a run on `rows` reads: the list pages, then
 * each row's review and book page.
 */
export async function savePages(rows: ReadonlyArray<Row>, dir: string): Promise<void> {
  const fake = fakeGoodreads([...rows])
  const lists = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const urls = [
    ...Array.from({ length: lists }, (_, i) => listPageUrl(FIXTURE_USER, i + 1)),
    ...rows.flatMap((row) => [reviewPageUrl(row.id), bookURL(row)])
  ]
  await mkdir(dir, { recursive: true })
  for (const url of urls) {
    const response = await fake.fetch(url, {})
    if (response.status !== 200) throw new Error(`the fake Goodreads answered ${response.status} for ${url}`)
    await Bun.write(join(dir, pageFileName(url)), await response.text())
  }
}
