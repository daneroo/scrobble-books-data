import { Clock, Deferred, Effect, Layer, Queue, Stream } from "effect"
import { type Browser, BrowserError, Chromium, type Cookie, type Tab } from "../browser.ts"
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
  /**
   * What the page shows `ms` after its `goto` ended, in a context on the
   * saved session file `sessionFile`; default the home page signed in.
   */
  readonly page?: (ms: number, sessionFile: string | undefined) => PageView
  /** How `goto` behaves; default it loads at once (`Effect.never`: it never loads). */
  readonly goto?: Effect.Effect<void, BrowserError>
  /** The context's cookies; default one. */
  readonly cookies?: ReadonlyArray<Cookie>
  /** What a visible context's storage state holds; default `{ cookies, origins: [] }`, as a headless one's. */
  readonly visibleState?: unknown
  /** How a person closing the window behaves; default at once (`Effect.never`: never). */
  readonly closed?: Effect.Effect<void>
  /** The browser is gone once the window is closed (quit, or crashed): the final storage state read fails. */
  readonly quits?: boolean
  /** Whether a snapshot can be read; default yes (`false`: every one fails). */
  readonly snapshots?: boolean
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
  // `started[n]`: the n-th page started loading (`goto`), from 1
  const started: Array<Deferred.Deferred<void>> = []
  const start = (n: number) => (started[n] ??= Deferred.makeUnsafe<void>())
  let gotos = 0
  let snapshots = 0
  const gone = (step: string) => Effect.fail(new BrowserError({ step, detail: "the browser has been closed" }))
  const tab = (sessionFile: string | undefined, headless: boolean, loaded: Queue.Queue<void>): Tab => {
    let loadedAt: number | undefined
    let windowClosed = false
    const state = () =>
      !headless && options.visibleState !== undefined
        ? options.visibleState
        : { cookies: options.cookies ?? [], origins: [] }
    return {
      goto: (url) =>
        Effect.suspend(() => Deferred.succeed(start(++gotos), undefined)).pipe(
          Effect.andThen(options.goto ?? Effect.void),
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((now) => {
            loadedAt = now
            events.push(`goto ${url}`)
            Queue.offerUnsafe(loaded, undefined)
          })
        ),
      view: Clock.currentTimeMillis.pipe(Effect.map((now) => page(now - (loadedAt ?? now), sessionFile))),
      cookies: () => Effect.succeed(options.cookies ?? [{ name: "session-id", value: "1" }]),
      storageState: Effect.suspend(() =>
        options.quits && windowClosed
          ? gone("storage state")
          : Effect.sync(() => {
            events.push("storage state")
            return state()
          })
      ),
      snapshot: Effect.suspend(() =>
        options.snapshots === false || (options.quits && windowClosed)
          ? gone("snapshot")
          : Effect.sync(() => {
            snapshots += 1
            return state()
          })
      ),
      loads: Stream.fromQueue(loaded),
      closed: (options.closed ?? Effect.void).pipe(
        Effect.andThen(Effect.sync(() => {
          windowClosed = true
          events.push("window closed")
        }))
      ),
      close: Effect.sync(() => {
        open -= 1
        events.push("close context")
      })
    }
  }
  const browser = (headless: boolean): Browser => ({
    userAgent: Effect.succeed(headless ? HEADLESS_AGENT : HEADLESS_AGENT.replace("HeadlessChrome", "Chrome")),
    newTab: ({ sessionFile, userAgent }) =>
      // the context's page loads, as `loads` gives them
      Queue.unbounded<void>().pipe(
        Effect.map((loaded) => {
          open += 1
          events.push(`context on ${sessionFile ?? "nothing"}${userAgent === undefined ? "" : ` as ${userAgent}`}`)
          return tab(sessionFile, headless, loaded)
        })
      ),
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
    /**
     * What was done, in order: `launch headless` or `visible`, `context on
     * <file>` (`as <agent>` if one was set), `goto <url>`, `window closed`,
     * `storage state`, `close …`.
     */
    events: () => [...events],
    /** Waits until a page starts loading (`goto`). */
    loading: Deferred.await(start(1)),
    /** Waits until the `n`-th page, from 1, in any browser, starts loading. */
    loads: (n: number) => Effect.suspend(() => Deferred.await(start(n))),
    /** Snapshots read (`Tab.snapshot`), in every context. */
    snapshots: () => snapshots,
    /** Browsers and contexts launched or opened and not yet closed. */
    open: () => open
  }
}
