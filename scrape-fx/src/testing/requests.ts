import { ConfigProvider, Layer } from "effect"
import { PageSource } from "../page-source.ts"
import { RequestPolicy } from "../request-policy.ts"
import { Session } from "../session.ts"

/**
 * For tests: a run's `RequestPolicy` over a `fetch`-like transport, with
 * `env` as the config's source and no session to check; with no rate cap
 * unless `env` sets one, so a test on the real clock does not wait for its
 * turns.
 */
export const requestsOver = (
  send: (url: string, init: RequestInit) => Promise<Response>,
  env: Record<string, string> = {}
) =>
  RequestPolicy.layer.pipe(
    Layer.provide(PageSource.fromFetch(send)),
    Layer.provide(Session.none),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ SCRAPE_RATE: "none", ...env })))
  )
