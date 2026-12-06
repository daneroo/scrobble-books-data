import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { ConfigProvider, Effect, Layer } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { effectTest } from "./effect-test.ts"
import { Publisher } from "./publisher.ts"

// The real upload (Bun's S3Client) against a fake S3: a local server that
// records each request and answers with `status`.

const SECRET = "secret-key-never-logged"
const S3_ENV = {
  S3_ACCESS_KEY_ID: "AKIATESTKEY",
  S3_SECRET_ACCESS_KEY: SECRET,
  S3_BUCKET: "bucket",
  S3_REGION: "us-east-1"
}

type Seen = { method: string; path: string; type: string | null; auth: string; body: string }
let seen: Array<Seen> = []
let status = 200
const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    seen.push({
      method: request.method,
      path: new URL(request.url).pathname,
      type: request.headers.get("content-type"),
      auth: request.headers.get("authorization") ?? "",
      body: await request.text()
    })
    return status === 200
      ? new Response("")
      : new Response(
        "<?xml version=\"1.0\"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
        { status, headers: { "content-type": "application/xml" } }
      )
  }
})
afterAll(() => server.stop(true))

let dir: string
let file: string
const CONTENT = "[\n  {\n    \"title\": \"a book\"\n  }\n]"
beforeEach(async () => {
  seen = []
  status = 200
  dir = await mkdtemp(join(tmpdir(), "scrape-fx-publisher-"))
  file = join(dir, "goodreads.json")
  await writeFile(file, CONTENT)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** `publish(file)` on the real upload, the fake S3 its endpoint, with `env` as the environment. */
const publish = (env: Record<string, string> = S3_ENV) =>
  Effect.gen(function*() {
    return yield* (yield* Publisher).publish(file)
  }).pipe(
    Effect.provide(
      Publisher.s3({ endpoint: server.url.origin }).pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
      )
    )
  )

effectTest(
  "uploads the file, as it is, to the bucket's goodreads.json as application/json, signed with the key",
  () =>
    Effect.gen(function*() {
      expect(yield* publish()).toBe("s3://bucket/goodreads.json")
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ method: "PUT", path: "/bucket/goodreads.json", body: CONTENT })
      expect(seen[0]!.type).toStartWith("application/json")
      expect(seen[0]!.auth).toContain("Credential=AKIATESTKEY/")
      expect(seen[0]!.auth).not.toContain(SECRET)
    })
)

effectTest("an S3 error is a failed upload, with S3's reason and never the secret key", () =>
  Effect.gen(function*() {
    status = 403
    const error = yield* Effect.flip(publish())
    expect(error).toMatchObject({ step: "publish", mode: "upload-failed" })
    expect(error.message).toContain("Access Denied")
    expect(error.message).not.toContain(SECRET)
  }))

effectTest(
  "a missing S3 variable fails when the upload is set up, naming it, before any request",
  () =>
    Effect.gen(function*() {
      const { S3_BUCKET: _, ...env } = S3_ENV
      const error = yield* Effect.flip(publish(env))
      expect(error).toMatchObject({ step: "setup", mode: "missing-credentials" })
      expect(error.message).toContain("unset: S3_BUCKET (secrets/S3.env)")
      expect(error.message).not.toContain(SECRET)
      expect(seen).toEqual([])
    })
)
