import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Clock, Console, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { Command } from "effect/cli"
import { type BrowserError, Chromium, openGoodreads, signIn } from "./browser.ts"
import type { PageState } from "./domain/classify.ts"
import { SESSION_DIR } from "./session.ts"

/** `bun run login` failed, exit 1: the check could not tell, or the sign-in failed. Already printed. */
export class LoginError extends Schema.TaggedError<LoginError>()("LoginError", {
  detail: Schema.String
}) {}

/** Failed sign-ins kept in the session folder, the newest. */
export const FAILED_KEPT = 5

/** What a check found: the page's state (`error`: the browser failed), and that said in words. */
type Checked = { readonly status: PageState | "error"; readonly detail: string }

/**
 * What a saved session file shows read headless, as a run reads it
 * (`openGoodreads`): `signed-in`, `signed-out`, `waf-challenge`, `unknown`…;
 * `error` when it could not be read (the browser failed).
 */
const check = (file: string) =>
  Effect.scoped(openGoodreads({ headless: true, sessionFile: file })).pipe(
    Effect.map((home): Checked => ({ status: home.state, detail: `the home page is ${home.state}` })),
    Effect.catchTag(
      "BrowserError",
      (e: BrowserError) => Effect.succeed<Checked>({ status: "error", detail: `${e.step}: ${e.detail}` })
    )
  )

/** `2026-12-09T14-03-05.123Z`: a UTC ISO time to the millisecond, safe in a file name. */
const fileTime = (millis: number) => new Date(millis).toISOString().replaceAll(":", "-")

/** `auth.<time>-<status>.json`: a sign-in's dated file; every `auth.*.json` but `auth.json` is a failed one. */
const isDated = (name: string) => name.startsWith("auth.") && name.endsWith(".json") && name !== "auth.json"

/** Prints `detail` and fails with it: exit 1. */
const fail = (detail: string) => Console.error(detail).pipe(Effect.andThen(Effect.fail(new LoginError({ detail }))))

/**
 * `bun run login` on the session folder `dir`, the saved session its
 * `auth.json`. It prints the status only, never the session.
 *
 * 1. Checks `auth.json` headless, as a run reads it. Signed in: nothing to
 *    do. Challenged, or anything else it cannot tell: fails, no browser.
 *    Signed out or missing: goes on.
 * 2. A sign-in: a visible browser at the home page, preloaded with
 *    `auth.json` if there is one, until a person closes its window.
 * 3. Saves its storage state as `auth.<UTC time>-pending.json` (mode 600,
 *    the folder 700), checks it headless, and names it by what it shows
 *    (`-signed-in`, `-signed-out`, `-waf-challenge`…).
 * 4. Signed in, renames it to `auth.json` (atomic); otherwise keeps it as a
 *    failed file, the newest `FAILED_KEPT` kept, and `auth.json` unchanged.
 *
 * Succeeds (exit 0) signed in or signed out; fails (exit 1) when a check
 * could not tell, or the sign-in failed.
 */
export const login = Effect.fn("login")(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const current = path.join(dir, "auth.json")

  const exists = yield* fs.exists(current)
  if (exists) {
    const { status, detail } = yield* check(current)
    if (status === "signed-in") return yield* Console.log("signed in, nothing to do")
    if (status !== "signed-out") return yield* fail(`the check couldn't tell: ${detail}; try again later`)
    yield* Console.log("signed out")
  } else {
    yield* Console.log(`no saved session (${current})`)
  }

  yield* Console.log("a browser window opens at the Goodreads home page: sign in, then close it")
  const { state, fromSnapshot } = yield* Effect.scoped(signIn(exists ? { sessionFile: current } : {})).pipe(
    Effect.catchTag("BrowserError", (e) => fail(`the sign-in failed, nothing saved: ${e.step}: ${e.detail}`))
  )
  if (fromSnapshot) yield* Console.log("the browser was gone before the final read: saving its last snapshot")

  const time = fileTime(yield* Clock.currentTimeMillis)
  const pending = path.join(dir, `auth.${time}-pending.json`)
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
  yield* fs.chmod(dir, 0o700)
  yield* fs.writeFileString(pending, JSON.stringify(state), { mode: 0o600 })
  yield* fs.chmod(pending, 0o600)

  const { status, detail } = yield* check(pending)
  const dated = path.join(dir, `auth.${time}-${status}.json`)
  yield* fs.rename(pending, dated)
  if (status === "signed-in") {
    yield* fs.rename(dated, current)
    return yield* Console.log("signed in: saved as auth.json")
  }

  const failed = [...(yield* fs.readDirectory(dir))].filter(isDated).sort()
  yield* Effect.forEach(
    failed.slice(0, Math.max(0, failed.length - FAILED_KEPT)),
    (name) => fs.remove(path.join(dir, name), { force: true }),
    { discard: true }
  )
  const kept = `kept as ${path.basename(dated)}; auth.json unchanged`
  if (status === "signed-out") return yield* Console.log(`signed out: ${kept}`)
  return yield* fail(`the check couldn't tell (${detail}): ${kept}`)
}, Effect.catchTag("PlatformError", (e) => fail(`the session folder: ${e.message}`)))

/** `bun run login` on the session folder `dir` (default `secrets/scrape-fx/`); `--help` runs nothing. */
export const command = (dir = SESSION_DIR) =>
  Command.make("login", {}, () => login(dir)).pipe(
    Command.withDescription(
      `Signs in to Goodreads for scrape-fx: writes the saved session, secrets/scrape-fx/auth.json (Playwright storage state; folder mode 700, files mode 600), which every run reads and never writes. Run it outside any container, on any machine with a screen.

First it checks auth.json headless, as a run reads it. Signed in: prints "signed in, nothing to do" and exits 0, no browser. Challenged by the WAF, or anything else it cannot tell: says so and exits 1, no browser; try again later. Signed out, or no file: a visible browser opens at the Goodreads home page, preloaded with the old auth.json if there is one. Sign in, then close the window.

Closing it saves the session (if the browser quit or crashed instead, the last snapshot of its cookies, taken in memory after every page load and every 5 s) as auth.<UTC time>-pending.json and checks it headless, then names it by what it shows (-signed-in, -signed-out, -waf-challenge…). Signed in, it becomes auth.json; otherwise auth.json is unchanged, and the file is kept as a failed one (the last ${FAILED_KEPT} kept). Prints the status only, never the session. Exits 0 signed in or signed out, 1 when a check could not tell or the sign-in failed.`
    )
  )

if (import.meta.main) {
  command().pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(Layer.merge(Chromium.playwright, BunServices.layer)),
    // login prints its own failures
    BunRuntime.runMain({ disableErrorReporting: true })
  )
}
