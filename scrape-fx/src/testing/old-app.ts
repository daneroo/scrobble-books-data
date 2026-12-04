/**
 * For the same-output test: runs the old app's own code (`apps/scrape`,
 * loaded by path, never changed) offline on a fake Goodreads, as its
 * `run.test.ts` does: its `runScrape` on a virtual clock, its page source
 * over `fetch`, its writer and CUE. Its `goodreads.json` goes to
 * `publishPath`, its staged files to a temporary directory deleted after;
 * or, with `savePages`, to that directory, left as the old app's
 * `--save-pages` leaves its data directory: the raw pages in `pages/`.
 *
 * Temporary: it goes once `scrape-fx` replaces `apps/scrape`. The old code is
 * loaded by a computed path, so neither `tsc` nor the linters here read it;
 * its packages come from `apps/scrape/node_modules` (the root `bun install`).
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const OLD_APP = join(import.meta.dir, "../../../apps/scrape/src")

type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** The parts of the old app's modules used here, as they are typed there. */
interface OldModules {
  run: {
    runScrape(options: {
      user: string
      sources: Record<"list" | "review" | "book", unknown>
      flow: unknown
      dataDir: string
      publishPath: string
      log: (line: string) => void
    }): Promise<{ ok: boolean; failure?: unknown }>
  }
  flow: {
    createFlow(
      settings: { concurrency: number; ratePerSecond: number },
      deps: { clock: unknown; random: () => number; onEvent: (event: unknown) => void }
    ): unknown
  }
  clock: { VirtualClock: new() => { settle<T>(promise: Promise<T>): Promise<T> } }
  outputs: { removeRunFiles(dataDir: string, options: { savePages: boolean }): Promise<void> }
  source: {
    signedInSource(options: {
      cookie: string
      userAgent: string
      timeoutMs: number
      step: "list-pages" | "review-pages" | "book-pages"
      fetch: Fetch
      clock: unknown
    }): unknown
  }
}

const load = async (): Promise<OldModules> => ({
  run: await import(join(OLD_APP, "run.ts")),
  flow: await import(join(OLD_APP, "flow/flow.ts")),
  clock: await import(join(OLD_APP, "flow/virtual-clock.ts")),
  source: await import(join(OLD_APP, "pages/source.ts")),
  outputs: await import(join(OLD_APP, "outputs.ts"))
})

/**
 * Writes the old app's `goodreads.json` for `user` on `fetch` to
 * `publishPath`; throws if its run fails. Settings as in its `run.test.ts`.
 * With `savePages`, its data directory is `savePages`, ended as its
 * `scrape.ts` ends one with `--save-pages` (`removeRunFiles`): the pages
 * stay, in `<savePages>/pages/`, under the old app's own file names.
 */
export async function oldAppOutput(
  fetch: Fetch,
  user: string,
  publishPath: string,
  { savePages }: { savePages?: string } = {}
): Promise<void> {
  const old = await load()
  const clock = new old.clock.VirtualClock()
  const flow = old.flow.createFlow(
    { concurrency: 2, ratePerSecond: 2 },
    { clock, random: () => 0.5, onEvent: () => {} }
  )
  const source = (step: "list-pages" | "review-pages" | "book-pages", timeoutMs: number) =>
    old.source.signedInSource({
      cookie: "session=abc123",
      userAgent: "Mozilla/5.0 Chrome",
      timeoutMs,
      step,
      fetch,
      clock
    })
  const dataDir = savePages ?? await mkdtemp(join(tmpdir(), "scrape-fx-old-app-"))
  try {
    const outcome = await clock.settle(
      old.run.runScrape({
        user,
        sources: {
          list: source("list-pages", 30_000),
          review: source("review-pages", 15_000),
          book: source("book-pages", 15_000)
        },
        flow,
        dataDir,
        publishPath,
        log: () => {}
      })
    )
    if (!outcome.ok) throw new Error(`the old app's run failed: ${JSON.stringify(outcome.failure)}`)
  } finally {
    if (savePages === undefined) await rm(dataDir, { recursive: true, force: true })
    else await old.outputs.removeRunFiles(dataDir, { savePages: true })
  }
}
