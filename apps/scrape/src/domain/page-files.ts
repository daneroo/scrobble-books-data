// Copied from old-scraper:apps/scrape/src/pages/cache.ts (`pageFileName`): the names the
// old app saves its raw pages under (`--save-pages`), so the new app reads a
// saved run's directory as the old app wrote it; only the formatting changed.

/**
 * The file a page is saved under: `list-p01.html` (by its `page`
 * parameter), `review-<id>.html`, `book-<bookId>.html`.
 */
export function pageFileName(url: string): string {
  const { pathname, searchParams } = new URL(url)
  if (pathname.startsWith("/review/list/")) {
    const page = searchParams.get("page") ?? "1"
    return `list-p${page.padStart(2, "0")}.html`
  }
  const review = /^\/review\/show\/(\d+)$/.exec(pathname)
  if (review !== null) return `review-${review[1]}.html`
  // "/book/show/6617037-debt", "/book/show/1111.The_Power_Broker"
  const book = /^\/book\/show\/(\d+)(?:[-.]|$)/.exec(pathname)
  if (book !== null) return `book-${book[1]}.html`
  throw new Error(`no saved-page name for ${pathname}`)
}
