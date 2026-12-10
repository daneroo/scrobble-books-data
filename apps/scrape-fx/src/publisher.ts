import { S3Client } from "bun"
import { Config, Context, Effect, Layer, Redacted } from "effect"
import { ScrapeError } from "./errors.ts"

/** The object's key in the bucket: the old app's (`old-scraper:apps/scrape/src/upload.ts`). */
const OBJECT_KEY = "goodreads.json"

/**
 * `--publish`: uploads a passing run's `goodreads.json` to the one public S3
 * object (`infra/s3/`), as the old app does (`old-scraper:apps/scrape/src/upload.ts`).
 */
export class Publisher extends Context.Service<Publisher, {
  /** Uploads the file at `path`; succeeds with where it went. */
  publish(path: string): Effect.Effect<string, ScrapeError>
}>()("scrape-fx/Publisher") {
  /** No `--publish`: the run never calls it. */
  static readonly none = Layer.succeed(
    Publisher,
    Publisher.of({ publish: () => Effect.die(new Error("no --publish: nothing is uploaded")) })
  )

  /**
   * The upload with Bun's `S3Client` (Effect has none), the app key and its
   * bucket read from the environment (`secrets/S3.env`) when the layer is
   * built: one unset or empty fails the run there (`missing-credentials`). No `AWS_*` variable or profile is used. Not retried, as in
   * the old app. `endpoint` is for tests only (a fake S3); a real run uses
   * AWS's.
   */
  static readonly s3 = ({ endpoint }: { endpoint?: string } = {}) =>
    Layer.effect(
      Publisher,
      Effect.gen(function*() {
        const env = yield* Config.all({
          S3_ACCESS_KEY_ID: Config.String("S3_ACCESS_KEY_ID").pipe(Config.withDefault("")),
          S3_SECRET_ACCESS_KEY: Config.Redacted("S3_SECRET_ACCESS_KEY").pipe(Config.withDefault(Redacted.make(""))),
          S3_BUCKET: Config.String("S3_BUCKET").pipe(Config.withDefault("")),
          S3_REGION: Config.String("S3_REGION").pipe(Config.withDefault(""))
        })
        // unset or empty, every one named, as the old app and a missing
        // GOODREADS_USER report it
        const missing = Object.entries(env)
          .filter(([, value]) => (Redacted.isRedacted(value) ? Redacted.value(value) : value) === "")
          .map(([name]) => name)
        if (missing.length > 0) {
          return yield* new ScrapeError({
            step: "setup",
            mode: "missing-credentials",
            detail: `unset: ${missing.join(", ")} (secrets/S3.env)`
          })
        }
        const bucket = env.S3_BUCKET
        const client = new S3Client({
          accessKeyId: env.S3_ACCESS_KEY_ID,
          secretAccessKey: Redacted.value(env.S3_SECRET_ACCESS_KEY),
          bucket,
          region: env.S3_REGION,
          ...(endpoint === undefined ? {} : { endpoint })
        })
        const publish = Effect.fn("Publisher.publish")(function*(path: string) {
          yield* Effect.tryPromise({
            try: () => client.write(OBJECT_KEY, Bun.file(path), { type: "application/json" }),
            catch: (e) =>
              new ScrapeError({
                step: "publish",
                mode: "upload-failed",
                detail: e instanceof Error ? e.message : String(e)
              })
          })
          return `s3://${bucket}/${OBJECT_KEY}`
        })
        return Publisher.of({ publish })
      })
    )
}
