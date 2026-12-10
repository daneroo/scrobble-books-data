# Secrets and Credentials

The .env files can be brought into shell scope with `source` or `.`

```bash
set -a && source secrets/<file>.env && set +a
```

## GOODREADS.env

Read by `bun run scrape`.

```bash
# the Goodreads user id, as in /review/list/<id>
GOODREADS_USER=nnnn
```

## S3.env

Written by `infra/s3/setup.sh`: the key of the app user, which can only write
`goodreads.json` in the bucket. Read by `bun run scrape --publish`, which reads
only these four variables.

```bash
# im-scrobble-books-app: write goodreads.json in im-scrobble-books, nothing else (infra/s3/setup.sh)
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_BUCKET=im-scrobble-books
S3_REGION=us-east-1
```

## scrape-fx/

The saved session: `auth.json` (and failed sign-ins), written only by
`bun run login` (the user signs in by hand, outside any container), read by
every `bun run scrape`, locally and in Docker (mounted read-only).

## browser-profile/

The old app's Goodreads session, kept only for a rollback (tag `old-scraper`,
steps on #109) until the close-out (P3.6); nothing reads it.
