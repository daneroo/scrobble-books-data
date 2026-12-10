import { Clock, Deferred, Effect, Layer } from "effect"
import { type Browser, type BrowserError, Chromium, type Cookie, type Tab } from "../browser.ts"
import type { PageView } from "../domain/classify.ts"

/** A headless Chromium's User-Agent, as Playwright's says it. */
export const HEADLESS_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36"

/** The Goodreads home page signed in or out (its `:signed_in'` or `:signed_out'` marker), or a WAF challenge, as `classifyPage` reads it. */
export const homePage = (state: "signed-in" | "signed-out" | "waf-challenge"): PageView => ({
  url: "https://www.goodreads.com/",
  html: {
    "signed-in": "<script>ga('set', 'dimension1', 'user:signed_in')</script>",
    "signed-out": "<script>ga('set', 'dimension1', 'user:signed_out')</script>",
    "waf-challenge": "<script>window.gokuProps = {}</script>"
  }[state]
})

export interface FakeOptions {
  /** What the page shows `ms` after its `goto` ended; default the home page signed in. */
  readonly page?: (ms: number) => PageView
  /** How `goto` behaves; default it loads at once (`Effect.never`: it never loads). */
  readonly goto?: Effect.Effect<void, BrowserError>
  /** The context's cookies; default one. */
  readonly cookies?: ReadonlyArray<Cookie>
}

/**
 * A fake Chromium for `Chromium`: no browser, a page that shows what
 * `page` says, on the test clock. It records what was launched, opened
 * and closed.
 */
export const fakeChromium = (options: FakeOptions = {}) => {
  const page = options.page ?? (() => homePage("signed-in"))
  const events: Array<string> = []
  let open = 0
  const loading = Deferred.makeUnsafe<void>()
  const tab = (sessionFile: string | undefined): Tab => {
    let loadedAt: number | undefined
    return {
      goto: (url) =>
        Deferred.succeed(loading, undefined).pipe(
          Effect.andThen(options.goto ?? Effect.void),
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((now) => {
            loadedAt = now
            events.push(`goto ${url}`)
          })
        ),
      view: Clock.currentTimeMillis.pipe(Effect.map((now) => page(now - (loadedAt ?? now)))),
      cookies: () => Effect.succeed(options.cookies ?? [{ name: "session-id", value: "1" }]),
      storageState: Effect.succeed({ cookies: options.cookies ?? [], origins: [], from: sessionFile }),
      close: Effect.sync(() => {
        open -= 1
        events.push("close context")
      })
    }
  }
  const browser = (headless: boolean): Browser => ({
    userAgent: Effect.succeed(headless ? HEADLESS_AGENT : HEADLESS_AGENT.replace("HeadlessChrome", "Chrome")),
    newTab: ({ sessionFile, userAgent }) =>
      Effect.sync(() => {
        open += 1
        events.push(`context on ${sessionFile ?? "nothing"} as ${userAgent}`)
        return tab(sessionFile)
      }),
    close: Effect.sync(() => {
      open -= 1
      events.push("close browser")
    })
  })
  const layer = Layer.succeed(
    Chromium,
    Chromium.of({
      launch: ({ headless }) =>
        Effect.sync(() => {
          open += 1
          events.push(`launch ${headless ? "headless" : "visible"}`)
          return browser(headless)
        })
    })
  )
  return {
    layer,
    /** What was done, in order: `launch headless`, `context on <file> as <agent>`, `goto <url>`, `close …`. */
    events: () => [...events],
    /** Waits until a page starts loading (`goto`). */
    loading: Deferred.await(loading),
    /** Browsers and contexts launched or opened and not yet closed. */
    open: () => open
  }
}
