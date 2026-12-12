# How the Goodreads feed evolved

This project keeps a history of my reading on Goodreads. Today the scrobbleCast
site reads one public file, `goodreads.json`.

## December 2026 · Effect and one process

Thousands of requests needed individual retries and shared limits on traffic. We
built `scrape-fx` alongside the existing scraper to manage retries, timeouts and
shared pauses with Effect v4. Matching JSON gave us confidence to retire the old
app and rename the new one `apps/scrape`. A
[saved session](adr/0002-auth-as-storage-state.md) let one manual sign-in serve
scheduled runs.

[Offline replay](https://github.com/daneroo/scrobble-books-data/issues/115) lets
us check output without contacting Goodreads.
[One Bun process](https://github.com/daneroo/scrobble-books-data/pull/121) made
each run easier to follow. It records how the run went in `runs.log` and what
changed in `changes.log`.

## October–November 2026 · Signed-in pages and S3

On October 28 the feed started returning 404. Goodreads also showed GitHub’s
servers a captcha. The
[replacement](https://github.com/daneroo/scrobble-books-data/issues/23) used
Playwright to access signed-in pages. It rebuilt `goodreads.json` from the list
of reviews, each review page and each book page.

We
[moved scheduled runs](https://github.com/daneroo/scrobble-books-data/pull/66)
to Docker at home. Publishing to S3 lets scrobbleCast read the latest file
directly. GitHub Actions still archives changes by
[mirroring the public file](../.github/workflows/mirror-scrape-s3.yml).

The site took a copy of the scraper’s
[Zod schema](../apps/scrape/src/domain/goodreads.ts) to check the feed it reads.
We kept [CUE](../cue/check-goodreads.cue) as an independent check on the output
so a disagreement could surface before publication.

## February–March 2024 · Bun and reading progress

[`scrape-ng`](https://github.com/daneroo/scrobble-books-data/commit/47d93d53c)
was a TypeScript rewrite on Bun so we could add reading progress. We dropped an
early sign-in experiment because RSS plus progress pages sufficed. By January
2025 the
[same Action](https://github.com/daneroo/scrobble-books-data/blob/d4e6b68132c2be4d3215ec7461d8005cdde35850/.github/workflows/scrape.yml)
ran both Deno (`apps/scrape`, later `scrape-deno`) and Bun every two hours. We
could compare their RSS output while Bun collected progress separately.

## September 2021 · Deno and RSS

A
[GitHub Action](https://github.com/daneroo/scrobble-books-data/blob/b76140f1e/.github/workflows/scrape.yml)
used Deno to turn Goodreads’ RSS feed into `goodreads-rss.json`. Committing the
file gave us both a feed and an archive. In May 2022 we added
[CUE checks](https://github.com/daneroo/scrobble-books-data/commit/2e78f9e8f) to
catch malformed data before committing it.
