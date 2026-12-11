# scrobble-books-data

[![CI - lint and unit tests](https://github.com/daneroo/scrobble-books-data/actions/workflows/unit.yml/badge.svg?branch=main)](https://github.com/daneroo/scrobble-books-data/actions/workflows/unit.yml)

Tracking reading data

This repo archives the latest version of my reading data, scraped from Goodreads
and committed to `main`.

Goodreads retired the RSS feed (404 since 2026-10-28) and shows GitHub's servers
a captcha, so the scraper (`apps/scrape`) runs outside GitHub.

**Publishing:** a passing `bun run publish` uploads `goodreads.json` to one
public S3 object, <https://im-scrobble-books.s3.amazonaws.com/goodreads.json>.
`mirror-scrape-s3.yml` commits it to `main` every two hours when it changed, and
fails when it is over 48 hours old.

Browse the data in the browser (flatgithub.com is gone):

- [Datasette Lite: goodreads.json](https://lite.datasette.io/?json=https://im-scrobble-books.s3.amazonaws.com/goodreads.json)
  — browse, facet, SQL

## Published files

- [`goodreads.json`](https://im-scrobble-books.s3.amazonaws.com/goodreads.json)
  — every book, its list-page fields and its reading timeline. The live copy, on
  S3; read by the scrobbleCast site.
- Mirrored to the repo root as
  [`goodreads.json`](https://raw.githubusercontent.com/daneroo/scrobble-books-data/main/goodreads.json)
  by the GitHub Action
  [`mirror-scrape-s3.yml`](https://github.com/daneroo/scrobble-books-data/actions/workflows/mirror-scrape-s3.yml):
  the record, copied every 2 hours.

## Layout

- `apps/scrape` — the logged-in scraper, in Effect, the one app of the bun
  workspace (the toolchain and `ci` are the root's)
- `cue/` — the CUE schema for `goodreads.json` (`check-goodreads.cue`), with an
  example file
- `.github/workflows/` — `mirror-scrape-s3.yml` (commits the S3 object to `main`
  if it changed; fails when it is over 48 hours old, or fails its CUE check),
  `unit.yml` (CI: `bun run ci`)
- `Justfile` — the Docker recipes (`just` lists them)
- `infra/` — `scrape/` (the Docker deployment: compose file, data), `s3/` (the
  S3 bucket's scripts)
- `thoughts/BACKLOG.md` — idea inbox
- `docs/` — lasting reference (agent docs)
- `docs/goodreads-schema.html` — the `goodreads.json` schema, field by field

## Usage

Use bun for local, just for Docker. The scraper never signs in: when runs fail
as signed-out, run the login again.

```bash
bun run setup     # bun install, then the pinned Chromium

bun run login     # outside any container: sign in by hand, saved to secrets/session/auth.json (read locally and in Docker)
bun run publish   # local: scrape to data/scrape/, then upload goodreads.json to S3

just              # Docker: list the recipes (docker-start, docker-logs, ...)
```

## Development

```bash
bun install
bun run ci       # the gate: dprint check, oxlint, markdownlint, tsc, bun test, CUE
bun run fmt      # fix formatting (and the lint fixes it can) when ci fails
bun run outdated # dependency updates (bun run outdated:fix to apply)
bun run git:log  # scrape commits per day
bun run e2e:replay # the scraper offline on the scrape recording in data/e2e/: identical or not
bun run e2e:record # a full scrape of Goodreads, saved as the new scrape recording

bun run scrape --help  # the scraper: the single entry point
```

dprint and the linters skip the vendored agent skills, the lockfiles, the saved
Goodreads pages (`apps/scrape/fixtures/`) and the published data files.

## Testing GitHub Actions locally

With [act](https://github.com/nektos/act) and Docker:

```bash
bun run act:unit # act -j unit --container-architecture linux/amd64
```

## Monitoring actions' commits

Check the git logs for frequency of scrape action commits: i.e. number of commit
per day

```bash
bun run git:log
## equivalent to:
git log | grep 'Latest book data' | cut -c22-31 | uniq -c | head -n 10
```

## Validating with `cue`

`bun run cue` vets the example files; to vet the published file:

```bash
(cd cue; cue fmt)
(cd cue; cue vet check-goodreads.cue ../goodreads.json)
```

## References

- [flat-data post](https://next.github.com/projects/flat-data)
- [GitHub Action - Flat Data](https://github.com/marketplace/actions/flat-data)
- [Git scraping: track changes over time by scraping to a Git repository](https://simonwillison.net/2020/Oct/9/git-scraping/)
- [Fire Example](https://github.com/simonw/ca-fires-history)
