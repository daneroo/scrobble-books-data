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

## Criteria

- [ ] **Same output** — the new app produces a `goodreads.json` identical to the
      old app's. Comparing the raw pages each saves (`--save-pages`) is optional
      tracing, not a criterion.
- [ ] **Better tested, faster tests** — what only full runs against the fake
      Goodreads test today (429, WAF challenge, timeouts, restarts, throttling)
      is tested per component, on the test clock with a fake page source, not a
      real service. No fixed target: as fast as the design allows.
- [ ] **Less machinery** — fewer lines of request machinery than the old app,
      counted with the same split for both.
- [ ] **Side by side** — both run in Docker for a few days, an hour apart, the
      new one publishing `goodreads-fx.json` to the same bucket; each update is
      compared to the other's.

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
