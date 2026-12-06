// Copied from apps/scrape/src/login/login.ts: `savedSession` and what it
// uses, unchanged but for the imports; `login` (the visible browser) stays
// in the old app, which `bun run login` runs.
import { type BrowserContext, chromium, type Page } from "playwright"
import { classifyPage, type PageState } from "./domain/classify.ts"
import type { Failure } from "./domain/failure.ts"
import { failureModeFor } from "./domain/page-state.ts"

/**
 * Either a session cookie and the browser's User-Agent (to send with it,
 * P7), or a named failure.
 */
export type SessionResult =
  | { ok: true; cookie: string; userAgent: string }
  | { ok: false; failure: Failure }

const GOODREADS = "https://www.goodreads.com"
/** How long to wait for each page or element. */
const ELEMENT_TIMEOUT_MS = 20_000
/** How long to wait for a signed-in or signed-out page (past a WAF challenge). */
const SETTLE_TIMEOUT_MS = 30_000
const POLL_MS = 500

/**
 * Every launch uses the full browser, with or without a window. Since
 * Playwright 1.65, the headless shell (the default without a window) and
 * the full browser cannot read each other's cookies (measured), so a
 * sign-in in `bun run login` was invisible to the scrape.
 */
const BROWSER = { channel: "chromium" } as const

/**
 * The saved browser profile (gitignored, under `secrets/`), written by
 * `bun run login`: the old app's, the same directory.
 */
export const PROFILE_DIR = `${import.meta.dir}/../../../secrets/browser-profile`

/** Where the profile is, and which Goodreads to ask. */
export interface ProfileOptions {
  profileDir?: string
  origin?: string
}

/**
 * The saved session, read in a headless browser on the profile. It never
 * signs in: signed out, it fails as `signed-out`, saying to run
 * `bun run login`.
 */
export async function savedSession({
  profileDir = PROFILE_DIR,
  origin = GOODREADS
}: ProfileOptions = {}): Promise<SessionResult> {
  // Headless Chromium says "HeadlessChrome" in its user agent; present as
  // the same Chrome, headed.
  const userAgent = await headedUserAgent()
  const context = await chromium.launchPersistentContext(profileDir, {
    ...BROWSER,
    headless: true,
    userAgent
  })
  try {
    const page = await firstPage(context)
    // the HTML, not every ad and image ("load"): `settle` then waits for
    // the signed-in or signed-out marker (the old app's "load" timed out at
    // 20 s in 11 of its 126 runs)
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" })
    const state = await settle(page)
    if (state === "signed-out") {
      return failure(page, "signed-out", "run bun run login")
    }
    if (state !== "signed-in") {
      return failure(
        page,
        failureModeFor(state),
        `the home page is ${state}, not signed in`
      )
    }
    const cookies = await context.cookies(`${origin}/`)
    return {
      ok: true,
      cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; "),
      userAgent: await page.evaluate(() => navigator.userAgent)
    }
  } finally {
    await context.close()
  }
}

async function firstPage(context: BrowserContext): Promise<Page> {
  const page = context.pages()[0] ?? (await context.newPage())
  page.setDefaultTimeout(ELEMENT_TIMEOUT_MS)
  return page
}

/** The headless browser's user agent, with "HeadlessChrome" made "Chrome". */
async function headedUserAgent(): Promise<string> {
  const browser = await chromium.launch({ ...BROWSER, headless: true })
  try {
    const probe = await browser.newPage()
    const agent = await probe.evaluate(() => navigator.userAgent)
    return agent.replace("HeadlessChrome", "Chrome")
  } finally {
    await browser.close()
  }
}

/** Waits briefly past a WAF challenge for the signed-in or signed-out marker. */
async function settle(page: Page): Promise<PageState> {
  return await waitFor(page, ["signed-in", "signed-out"], SETTLE_TIMEOUT_MS)
}

/** Polls the page until it is in one of `states`, or time runs out. */
async function waitFor(
  page: Page,
  states: ReadonlyArray<PageState>,
  timeoutMs: number
): Promise<PageState> {
  const deadline = Date.now() + timeoutMs
  let state: PageState = "unknown"
  while (Date.now() < deadline) {
    state = await stateOf(page)
    if (states.includes(state)) return state
    await page.waitForTimeout(POLL_MS)
  }
  return state
}

function failure(
  page: Page,
  mode: Failure["mode"],
  detail: string
): { ok: false; failure: Failure } {
  return {
    ok: false,
    failure: { step: "login", mode, detail, url: page.url() }
  }
}

async function stateOf(page: Page): Promise<PageState> {
  try {
    return classifyPage({ url: page.url(), html: await page.content() })
  } catch {
    // content() throws while the page is navigating
    return "unknown"
  }
}
