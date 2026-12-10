import { Clock, Context, Effect, FileSystem, Layer, Path } from "effect"
import * as config from "./config.ts"
import type { PageState } from "./domain/classify.ts"
import { pageFileName } from "./domain/page-files.ts"
import { failureModeFor } from "./domain/page-state.ts"
import { increment, rejectedKept } from "./monitoring.ts"

/** A rejected page: a 200 that is not a usable page, by what it shows (`kind`). */
export type Rejected = {
  readonly url: string
  /** What the page shows (`classifyPage`): `unknown`, `signed-out`, `waf-challenge`… */
  readonly kind: PageState
  readonly body: string
}

/** `2026-12-09T14-03-05.123Z`: an ISO time to the millisecond, safe in a file name. */
const fileTime = (millis: number) => new Date(millis).toISOString().replaceAll(":", "-")

/** `review-1`: the page's saved-page name, without `.html`; `page` for a URL with none. */
const pageName = (url: string) => {
  try {
    return pageFileName(url).replace(/\.html$/, "")
  } catch {
    return "page"
  }
}

/**
 * Where a run keeps its rejected pages' bodies, for analysis: a folder
 * outside `pages/`, kept across runs. Only 200s are rejected pages; a
 * non-200's body (a 202 challenge, a 429, a 5xx) is never read
 * (`PageSource.fromFetch`), so never kept.
 */
export class RejectedPages extends Context.Service<RejectedPages, {
  /**
   * Writes `page`'s body to `<dir>/<ISO time>-<kind>-<page>.html`, logs the
   * path, then deletes every file in `dir` but the newest
   * `SCRAPE_REJECTED_KEPT` (by name, which starts with the time). It never
   * fails: a page that cannot be kept is logged, and the run goes on.
   */
  keep(page: Rejected): Effect.Effect<void>
}>()("scrape-fx/RejectedPages") {
  /** Rejected pages kept in `dir`; `config.rejectedKept` read when built. */
  static readonly layer = (dir: string) =>
    Layer.effect(
      RejectedPages,
      Effect.gen(function*() {
        const kept = yield* config.rejectedKept
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const prune = Effect.gen(function*() {
          const names = [...(yield* fs.readDirectory(dir))].sort()
          yield* Effect.forEach(
            names.slice(0, Math.max(0, names.length - kept)),
            (name) => fs.remove(paths.join(dir, name), { force: true }),
            { discard: true }
          )
        })
        return RejectedPages.of({
          keep: Effect.fn("RejectedPages.keep")(function*({ url, kind, body }: Rejected) {
            const file = paths.join(dir, `${fileTime(yield* Clock.currentTimeMillis)}-${kind}-${pageName(url)}.html`)
            yield* Effect.gen(function*() {
              yield* fs.makeDirectory(dir, { recursive: true })
              yield* fs.writeFileString(file, body)
              yield* increment(rejectedKept, { url, mode: failureModeFor(kind), file })
              yield* Effect.logWarning(`rejected page kept: ${file}`)
              yield* prune
            }).pipe(
              Effect.catch((e) => Effect.logWarning(`rejected page not kept (${url}): ${e.message}`))
            )
          })
        })
      })
    )

  /** Rejected pages not kept: offline runs and tests. */
  static readonly none = Layer.succeed(RejectedPages, RejectedPages.of({ keep: () => Effect.void }))
}
