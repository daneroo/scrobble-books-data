import { Context, Duration, Effect, Fiber, Layer, Option, Queue, Ref, Schedule, Schema, Stream } from "effect"
import { readFile } from "node:fs/promises"
import * as playwright from "playwright"
import { classifyPage, type PageState, type PageView } from "./domain/classify.ts"

/** A browser step that failed (Playwright's error): `step` names it, `detail` is its message. */
export class BrowserError extends Schema.TaggedError<BrowserError>()("BrowserError", {
  step: Schema.String,
  detail: Schema.String
}) {}

/** One cookie of a browser context. */
export type Cookie = { readonly name: string; readonly value: string }

/**
 * A browser context with its one page: its own cookies, from the saved
 * session it was opened on, and its own User-Agent.
 */
export interface Tab {
  /** Loads `url`, as far as its HTML (`domcontentloaded`), not every ad and image. */
  readonly goto: (url: string) => Effect.Effect<void, BrowserError>
  /** The page's URL and HTML now; fails while the page is navigating. */
  readonly view: Effect.Effect<PageView, BrowserError>
  /** The context's cookies for `url`. */
  readonly cookies: (url: string) => Effect.Effect<ReadonlyArray<Cookie>, BrowserError>
  /** The context's storage state (Playwright's, IndexedDB included), as a saved session holds it. */
  readonly storageState: Effect.Effect<unknown, BrowserError>
  /**
   * The storage state as far as it can be read without opening a page: the
   * context's cookies now, with the origins (local storage, IndexedDB) of
   * the saved session it was opened on. A full read (`storageState`) opens
   * a helper page for every saved origin no window shows: in a visible
   * browser, a tab.
   */
  readonly snapshot: Effect.Effect<unknown, BrowserError>
  /** One element for every page load (`load`, a main-frame navigation) in any page of the context, from now on. */
  readonly loads: Stream.Stream<void>
  /**
   * Waits until a person has closed every window of the context (the
   * first, and any it opened), or the browser is gone.
   */
  readonly closed: Effect.Effect<void>
  /** Closes the context and its page; never fails. */
  readonly close: Effect.Effect<void>
}

/** A launched Chromium. */
export interface Browser {
  /** The browser's own User-Agent, from a blank page. */
  readonly userAgent: Effect.Effect<string, BrowserError>
  /**
   * A fresh context with one page, on the saved session file `sessionFile`
   * (none: no session), sending `userAgent` (none: the browser's own).
   */
  readonly newTab: (options: {
    readonly sessionFile: string | undefined
    readonly userAgent: string | undefined
  }) => Effect.Effect<Tab, BrowserError>
  /** Closes the browser, and every context left open; never fails. */
  readonly close: Effect.Effect<void>
}

/**
 * Chromium, the full browser, with a window (`headless: false`) or
 * without. The live layer is Playwright's; tests use a fake
 * (`testing/fake-browser.ts`), so no test needs a real Chromium.
 */
export class Chromium extends Context.Service<Chromium, {
  readonly launch: (options: { readonly headless: boolean }) => Effect.Effect<Browser, BrowserError>
}>()("scrape-fx/Chromium") {
  /** Playwright's Chromium, the full browser (`channel: "chromium"`), headless or not. */
  static readonly playwright = Layer.succeed(
    Chromium,
    Chromium.of({
      launch: ({ headless }) =>
        call("launch", () => playwright.chromium.launch({ ...BROWSER, headless })).pipe(Effect.map(browserOf))
    })
  )
}

/**
 * Every launch uses the full browser, with or without a window. Since
 * Playwright 1.65, the headless shell (the default without a window) and
 * the full browser cannot read each other's cookies (measured), so a
 * sign-in in a visible browser would be invisible to a headless read.
 */
const BROWSER = { channel: "chromium" } as const

/** A Playwright call, its error a `BrowserError` named `step`. */
const call = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (e) => new BrowserError({ step, detail: e instanceof Error ? e.message : String(e) })
  })

/** Closes with Playwright's `close`, a failure ignored (the browser may be gone already). */
const closing = (step: string, close: () => Promise<void>) => call(step, close).pipe(Effect.ignore)

const browserOf = (browser: playwright.Browser): Browser => ({
  userAgent: call("user agent", async () => {
    const probe = await browser.newPage()
    try {
      return await probe.evaluate(() => navigator.userAgent)
    } finally {
      await probe.context().close()
    }
  }),
  newTab: ({ sessionFile, userAgent }) =>
    call("context", async () => {
      const context = await browser.newContext({
        ...(sessionFile === undefined ? {} : { storageState: sessionFile }),
        ...(userAgent === undefined ? {} : { userAgent })
      })
      try {
        // the saved session's origins, for snapshots
        const saved: unknown = sessionFile === undefined ? {} : JSON.parse(await readFile(sessionFile, "utf8"))
        const origins = typeof saved === "object" && saved !== null && "origins" in saved ? saved.origins : []
        const page = await context.newPage()
        page.setDefaultTimeout(Duration.toMillis(STEP_DEADLINE))
        return tabOf(context, page, origins)
      } catch (e) {
        await context.close()
        throw e
      }
    }),
  close: closing("close browser", () => browser.close())
})

const tabOf = (context: playwright.BrowserContext, page: playwright.Page, origins: unknown): Tab => ({
  // the HTML, not every ad and image ("load"): `settle` then waits for the
  // signed-in or signed-out marker (the old app's "load" timed out at 20 s
  // in 11 of its 126 runs)
  goto: (url) => call("goto", () => page.goto(url, { waitUntil: "domcontentloaded" })).pipe(Effect.asVoid),
  view: call("view", async () => ({ url: page.url(), html: await page.content() })),
  cookies: (url) => call("cookies", () => context.cookies(url)),
  storageState: call("storage state", () => context.storageState({ indexedDB: true })),
  snapshot: call("snapshot", async () => ({ cookies: await context.cookies(), origins })),
  loads: Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const loaded = () => {
          Queue.offerUnsafe(queue, undefined)
        }
        const navigated = (frame: playwright.Frame) => {
          if (frame.parentFrame() === null) loaded()
        }
        const watch = (p: playwright.Page) => p.on("load", loaded).on("framenavigated", navigated)
        context.on("page", watch)
        for (const p of context.pages()) watch(p)
        return { loaded, navigated, watch }
      }),
      ({ loaded, navigated, watch }) =>
        Effect.sync(() => {
          context.off("page", watch)
          for (const p of context.pages()) p.off("load", loaded).off("framenavigated", navigated)
        })
    )
  ),
  // the old app's `allWindowsClosed`: the context outlives its pages, so
  // its storage state can still be read once the last window is closed
  closed: Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void)
    const check = () => {
      if (context.pages().length === 0) done()
    }
    const watch = (p: playwright.Page) => p.on("close", check)
    const browser = context.browser()
    context.on("page", watch)
    for (const p of context.pages()) watch(p)
    context.on("close", done)
    browser?.on("disconnected", done)
    check()
    return Effect.sync(() => {
      context.off("page", watch)
      for (const p of context.pages()) p.off("close", check)
      context.off("close", done)
      browser?.off("disconnected", done)
    })
  }),
  close: closing("close context", () => context.close())
})

/** Goodreads' home page, where the session shows. */
const HOME = "https://www.goodreads.com/"

/** How long one step on the page (loading it, reading it) may take: the old app's 20 s per element. */
const STEP_DEADLINE = Duration.seconds(20)
/** How long the home page may take to show signed in or signed out (past a WAF challenge). */
const SETTLE_DEADLINE = Duration.seconds(30)
/** How often the page is read while it settles. */
const POLL = Duration.millis(500)

/** `step` failed as a `BrowserError` once `STEP_DEADLINE` passed, on the clock (a test's: `TestClock`). */
const withDeadline = (step: string) => <A>(effect: Effect.Effect<A, BrowserError>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: STEP_DEADLINE,
      orElse: () => Effect.fail(new BrowserError({ step, detail: `no answer in ${Duration.format(STEP_DEADLINE)}` }))
    })
  )

const settled = (state: PageState) => state === "signed-in" || state === "signed-out"

/**
 * Reads the page every `POLL` until it shows signed in or signed out, for
 * at most `SETTLE_DEADLINE`; then what it last showed. A page that cannot
 * be read (it is navigating) shows nothing known: `unknown`.
 */
const settle = Effect.fnUntraced(function*(tab: Tab, url: string) {
  const seen = yield* Ref.make<{ state: PageState; url: string }>({ state: "unknown", url })
  const look = tab.view.pipe(
    withDeadline("view"),
    Effect.map((view) => ({ state: classifyPage(view), url: view.url })),
    Effect.catchTag(
      "BrowserError",
      () => Ref.get(seen).pipe(Effect.map((last) => ({ ...last, state: "unknown" as const })))
    ),
    Effect.tap((now) => Ref.set(seen, now))
  )
  const done = yield* look.pipe(
    Effect.repeat({ schedule: Schedule.spaced(POLL), until: (now) => settled(now.state) }),
    Effect.timeoutOption(SETTLE_DEADLINE)
  )
  return Option.isSome(done) ? done.value : yield* Ref.get(seen)
})

/** How often a sign-in snapshots its session while its window is open, besides after every page load. */
const SNAPSHOT_EVERY = Duration.seconds(5)

/**
 * A sign-in: Goodreads' home page in a fresh visible Chromium, on the saved
 * session file `sessionFile` (none: no session), left to a person until
 * they close its window; then the context's storage state (IndexedDB
 * included), to save as a saved session. The browser is the scope's:
 * closed when it closes, a stop included.
 *
 * While the window is open, a snapshot (`Tab.snapshot`), kept in memory
 * only, is taken after every page load and every `SNAPSHOT_EVERY`. If the
 * browser is gone before the final read (quit, or crashed), the last
 * snapshot is the state (`fromSnapshot`); with none, the sign-in fails.
 */
export const signIn = Effect.fn("signIn")(function*(options: { readonly sessionFile?: string }) {
  const chromium = yield* Chromium
  const browser = yield* Effect.acquireRelease(chromium.launch({ headless: false }), (b) => b.close)
  // the visible browser's own User-Agent: no probe, which would open a window
  const tab = yield* Effect.acquireRelease(
    browser.newTab({ sessionFile: options.sessionFile, userAgent: undefined }),
    (t) => t.close
  )
  const last = yield* Ref.make(Option.none<unknown>())
  const snap = tab.snapshot.pipe(Effect.flatMap((s) => Ref.set(last, Option.some(s))), Effect.ignore)
  const snapshots = yield* Effect.forkScoped(
    Effect.all([
      tab.loads.pipe(Stream.runForEach(() => snap)),
      snap.pipe(Effect.repeat(Schedule.spaced(SNAPSHOT_EVERY)))
    ], { concurrency: 2, discard: true })
  )
  // a load that fails or is slow shows in the window: the person decides
  yield* tab.goto(HOME).pipe(withDeadline("goto"), Effect.ignore)
  yield* tab.closed
  yield* Fiber.interrupt(snapshots)
  return yield* tab.storageState.pipe(
    Effect.map((state) => ({ state, fromSnapshot: false })),
    Effect.catchTag("BrowserError", (e) =>
      Ref.get(last).pipe(
        Effect.flatMap(Option.match({
          onNone: () => Effect.fail(e),
          onSome: (state) => Effect.succeed({ state, fromSnapshot: true })
        }))
      ))
  )
})

/** Goodreads' home page in Chromium, open on a saved session, while the scope is open. */
export interface HomePage {
  /** What the page shows: signed in or out once settled; otherwise what it last showed. */
  readonly state: PageState
  /** The page's URL then. */
  readonly url: string
  /** The User-Agent the browser sends: its own, "HeadlessChrome" made "Chrome". */
  readonly userAgent: string
  /** The `Cookie` header for Goodreads: every cookie of the context for the home page. */
  readonly cookie: Effect.Effect<string, BrowserError>
  /** The context's storage state now, to save as a saved session. */
  readonly storageState: Effect.Effect<unknown, BrowserError>
}

/**
 * Opens Goodreads' home page in a fresh Chromium, headless or visible, on
 * the saved session file `sessionFile` (none: no session). The browser and
 * its context are the scope's: closed when it closes, a stop included.
 */
export const openGoodreads = Effect.fn("openGoodreads")(function*(options: {
  readonly headless: boolean
  readonly sessionFile?: string
}) {
  const chromium = yield* Chromium
  const browser = yield* Effect.acquireRelease(chromium.launch({ headless: options.headless }), (b) => b.close)
  // headless Chromium says "HeadlessChrome" in its User-Agent: present as
  // the same Chrome, with a window
  const userAgent = (yield* browser.userAgent).replace("HeadlessChrome", "Chrome")
  const tab = yield* Effect.acquireRelease(
    browser.newTab({ sessionFile: options.sessionFile, userAgent }),
    (t) => t.close
  )
  yield* tab.goto(HOME).pipe(withDeadline("goto"))
  const { state, url } = yield* settle(tab, HOME)
  return {
    state,
    url,
    userAgent,
    cookie: tab.cookies(HOME).pipe(
      Effect.map((cookies) => cookies.map((c) => `${c.name}=${c.value}`).join("; "))
    ),
    storageState: tab.storageState
  } satisfies HomePage
})
