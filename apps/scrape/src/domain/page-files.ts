/**
 * The file a page is saved under: `list-p01.html` (by its `page`
 * parameter), `review-<id>.html`, `book-<bookId>.html`. A scrape recording
 * is read back by these names, so they never change.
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
