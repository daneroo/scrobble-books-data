// Copied from old-scraper:apps/scrape/src/failure.ts: `failureModeFor`, unchanged.
import type { PageState } from "./classify.ts"

/** The failure a page in this state stands for (the one shared mapping). */
export function failureModeFor(state: PageState): string {
  switch (state) {
    case "waf-challenge":
    case "captcha":
    case "device-verification":
    case "bad-credentials":
    case "signed-out":
      return state
    case "redirect":
      return "redirect-to-sign-in"
    default:
      // signed-in where it shouldn't matter, still on the form, or a page
      // with no known marker
      return "layout-change"
  }
}
