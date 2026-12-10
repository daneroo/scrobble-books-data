/**
 * The failure the pure domain code (parsers, checks) throws; the Effect code
 * turns it into a `ScrapeError` (`../errors.ts`). Copied from
 * old-scraper:apps/scrape/src/failure.ts, without what only the old machinery used.
 */
export type Step =
  | "setup"
  | "login"
  | "list-pages"
  | "review-pages"
  | "book-pages"
  | "checks"
  | "outputs"

export interface Failure {
  step: Step
  /** A failure mode, e.g. "layout-change", "count-mismatch". */
  mode: string
  /** What was seen, in a few words. */
  detail: string
  /** The page the failure was seen on. */
  url?: string | undefined
}

export class ScrapeFailure extends Error implements Failure {
  override name = "ScrapeFailure"
  readonly step: Step
  readonly mode: string
  readonly detail: string
  readonly url: string | undefined

  constructor({ step, mode, detail, url }: Failure) {
    super(`${step} ${mode}: ${detail}`)
    this.step = step
    this.mode = mode
    this.detail = detail
    this.url = url
  }
}
