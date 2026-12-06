# Effect rewrite: goals and criteria

How we judge the whole rewrite. Criteria are added here as they come up in
discussion. Temporary: deleted once the rewrite is judged.

## Goal

Learn [Effect](https://effect.website/) and set the baseline for adopting it in
other projects: a rewrite of the scraper in Effect that we judge better tested,
simpler to understand, and producing the same output.

## Decisions

- Rewrite beside: a new project, `scrape-fx/` at the repo root, next to
  `apps/scrape`, which stays untouched and live until the switch.
- `scrape-fx/` is independent of the monorepo while we develop: its own
  `package.json`, `bun.lock`, tsconfig, lint, skill and `ci`; it copies the
  domain code it needs (parsers, fixtures) instead of importing it. The root
  tools ignore it; CI runs its `ci` as a separate step.
- No urgency and no partial use: once it meets the criteria below, `scrape-fx/`
  becomes `apps/scrape`.
- Work merges back to `main` as it goes; `bun run ci` must pass.
- Four jobs, kept apart: **download** a page (Effect: requests, failures),
  **parse** its HTML into data (plain functions), **assemble** the records into
  `goodreads.json` (plain functions, checks, CUE), **cope with trouble**
  (Effect: retries, waits, rate limit, restarts).
- Order of work: download + parse + assemble, tested on saved pages until the
  same `goodreads.json` comes out; then coping with trouble, on the test clock;
  then the schedule and the upload; then both side by side.
- The list-page download already in `scrape-fx/src` (written before the plan) is
  kept as the start, once a stalled download is cancelled.
- The reference is the real `goodreads.json` the live old scraper produces: the
  new one matches its structure, and the two give the same output when run at
  the same time. The old app's fake Goodreads is not the reference.
- Intermediate tests may use synthetic data (the fake Goodreads) and the pages
  of one old-app run with `--save-pages`, with that run's `goodreads.json`;
  neither is the final criterion. The new app's local data goes in
  `data/scrape-fx/` (gitignored).
- The reference run: one run of the old app from this branch (same code as the
  Docker container's `main`), `--save-pages`, never `--publish`, at a time clear
  of the container's runs (minute 4 of every second hour, UTC); its pages and
  `goodreads.json` copied to `data/reference/`. Made once review and book pages
  are built.
- The parsers stay as copied (zod, throwing) through step 1, each call wrapped
  once in `Effect.try`; moving them to `Schema` is a later change, checked by
  the same comparison (research: `research/effect-migration.md` lines 264, 284).
- Monitoring through Effect (its logger, spans, metrics), in any format: a run
  must show, live (`docker logs`) and afterwards, its progress, timings,
  retries, timeouts and failures. The old log text is not copied. The last 100
  runs' logs stay on disk (`data/scrape-fx/logs/`), so a run can be looked at
  afterwards; no extra service.
- Same options and defaults as the old app: `--publish`, `--save-pages`, `-c`
  (requests at once, 3), `--rate` (requests started per second, 6); the same
  per-request numbers (15 s timeout, 6 attempts). The same session: the one
  `bun run login` saved; the scraper never signs in.
- Side by side: the two containers an hour apart; runs take at most 27 minutes
  (92 runs), so they don't overlap.
- Everywhere: what the old app hand-rolled is replaced by Effect's own mechanism
  when Effect has one (looked up in the 4.2.0 source); only where it has none is
  the old app's way ported.
- The integrity checks stay, as plain code over the assembled data: a book
  missing or listed twice, or a review page's shelf unlike its list row, fails
  the run; works listed twice and "date added" unlike the "Shelved" day are
  warnings.
- Coping with trouble has two levels. Inner: a page that times out, gets a 5xx
  or a 429 is retried alone (up to 6 attempts, longer waits). Outer: a WAF
  challenge pauses every request; after the wait the run goes on with the pages
  not yet done, the challenged page included, from memory; the session is
  checked first, as a restart does today. No pass restart, no reading back from
  disk.
- The pause lasts what today's restart takes: the 60 s wait plus about 20 s from
  the new pass's start to its first book page (5 runs on 2026-12-04, in
  `infra/scrape/data/logs/`): 80 s. In 101 runs since 2026-11-26 no run had more
  than 3 challenges, and each cleared.
- Pauses are bounded by time, not by a count: a run keeps pausing while it can
  still end before the next scheduled run. Runs take 9 to 27 minutes (median 22,
  92 runs), the schedule is every 2 hours: about 70 pauses of 80 s. When the
  next scheduled time comes during a run, a setting chooses: stop the running
  job, or postpone the next run (today's cron skips that time and logs it). Both
  are built; which is the default is decided later.
- Throttling (today: over 100 retries in a pass, 10 failures in a row, a
  `Retry-After` over 60 s, or a request out of its attempts) pauses every
  request like a WAF challenge, under the same time bound, and resumes from
  memory. After a 429, every request holds back for its `Retry-After`, not only
  the one that got it.
- Every number in one config, each named with the loop it governs and how it
  composes with the others (per-request timeout and attempts, backoff, the
  `Retry-After` hold-back and its ceiling, the throttle thresholds, the pause
  length and its time bound, concurrency, rate): numbers and composition can
  both change without touching the loops. The loops themselves are Effect's
  (schedules, timeouts, concurrency); our part is documenting each parameter and
  the Effect operator it is passed to. The file is named for what it is,
  `config` (the old app's `limits.ts` is the starting list, not the name), read
  through Effect's `Config`.
- No upload to S3 until the new app is known good. Then it publishes
  `goodreads-fx.json`; the bucket policy (`infra/s3/app-policy.json`, which
  grants only `goodreads.json`) is changed only then.

### Outputs and comparison (#90)

Each app writes only to `data/<app>/`: the repo's `data/` locally,
`infra/scrape/data/` in Docker. No run writes the root `goodreads.json`; it is
git's copy (the mirror's).

```text
data/                      local (repo)
  scrape/                  old app
    goodreads.json
    logs/
  scrape-fx/               new app
    goodreads.json
    logs/
  reference/               test pages, saved once

infra/scrape/data/         docker
  scrape/                  old app
    goodreads.json
    logs/
  scrape-fx/               new app
    goodreads.json
    logs/
  compare/                 the compare container
    compare.log
```

- The old app's raw pages stay in `data/scrape/pages/` during a run; its cleanup
  deletes only those, never `goodreads.json` or `logs/`.
- A third container, `compare`, temporary (deleted at the switch), mounts
  `scrape/` and `scrape-fx/` read-only and `compare/` read-write. It checks both
  `goodreads.json` every minute; when either one's write time changes, it
  appends to `compare/compare.log`. Each app writes its file only after a
  passing run, by a rename, so a change means a run passed: a compare every
  hour.
- One entry:

  ```text
  --- 2026-12-05 07:25:02Z ---
  scrape     2026-12-05 06:28:51Z  1462 books  3492445 bytes  sha256 1a2b3c4
  scrape-fx  2026-12-05 07:24:36Z  1461 books  3490947 bytes  sha256 5d6e7f8
  (diff --side-by-side --suppress-common-lines: old on the left)
  ```

  with `same` in place of the diff when the bytes are identical.

- Every difference is explained (a Goodreads change between the two runs, or a
  bug).
- `scrape-fx`'s own code is not touched for this; its `compare.ts` and
  `bun run compare` are deleted.

## Criteria

Judged 2026-12-05 (#92); local times EST.

- [x] **Same output** — the new app produces a `goodreads.json` identical to the
      old app's. Comparing the raw pages each saves (`--save-pages`) is optional
      tracing, not a criterion.
  - Met: byte-identical offline on the reference pages (#85), live back to back
    (#88), and in Docker on 2026-12-05 (below).
- [x] **Better tested, faster tests** — what only full runs against the fake
      Goodreads test today (429, WAF challenge, timeouts, restarts, throttling)
      is tested per component, on the test clock with a fake page source, not a
      real service. No fixed target: as fast as the design allows.
  - Met: `scrape-fx` `bun test`, 96 tests in 12 s, against the old app's 140 s
    `ci`.
- [ ] **Less machinery** — fewer lines of request machinery than the old app,
      counted with the same split for both.
  - Not met in spirit: 1,553 lines against 2,070 (25% fewer), by file name.
    Every old behaviour was carried over (child-process cron, stop or postpone,
    throttle thresholds), so the libraries changed but the requirements did not.
- [x] **Side by side** — both run in Docker for a few days, an hour apart, the
      new one publishing `goodreads-fx.json` to the same bucket; each update is
      compared to the other's.
  - Met, the owner's call after one day, compared on disk by the `compare`
    container instead of in the bucket (#90): 2026-12-05 03:04–16:04, 7 runs
    each. scrape-fx passed 7 of 7; the old app 5 of 7, both failures a WAF
    challenge then an unknown home page, which scrape-fx survived once by
    pausing again. Every difference was an upstream change between the two runs
    (a book started, a progress update, a description).

## Baseline: `apps/scrape` (2026-12-04)

- `bun run ci`: about 140 s, about 130 of them in `run.test.ts` (84 tests, each
  a full run against the fake Goodreads).
- Non-test lines, split by file name (not yet read to confirm; `scrape.ts`,
  `list/scrape.ts`, `review/scrape.ts` and `book/scrape.ts` may mix the two):
  - machinery, about 2,070: `flow/*`, `pages/*`, `cron.ts`, `run.ts`,
    `failure.ts`, `logs.ts`, `limits.ts`, `cli.ts`, `upload.ts`, `progress.ts`,
    `restart.ts`, `scrape.ts`
  - domain, about 2,175: `goodreads.ts`, `list/*`, `review/*`, `book/*`,
    `report.ts`, `outputs.ts`, `login*`
  - test helper: `testing/fake-goodreads.ts`, 485
