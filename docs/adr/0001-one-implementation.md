# One implementation: retire the old scraper before the Effect work

Two scrapers ran side by side until 2026-12-10: the old app and its Effect
rewrite (then `apps/scrape-fx`), alternating hourly, both publishing to the same
S3 object, with a `compare` container diffing their outputs. We retired the old
app as soon as the rewrite could explain each of its own runs (P2: `runs.log`,
`changes.log`), and before the bulk of the Effect work (P4), so that there is
one implementation and the refactor happens once, in the final layout and
toolchain (roadmap D1, decided 2026-12-09; carried out in P3, #108, #109).

## Considered Options

- **Retire first (chosen):** P1 (own sign-in and tests) → P2 (visibility) → P3
  (retire, rename, one toolchain) → P4 (idiomatic Effect). It ends the doubled
  Goodreads traffic and the second of everything: two images on a GUI desktop
  base, two toolchains, two CI workflows, two lockfiles, two sign-ins.
- **Sol's order:** P1 → P2 → the reliability parts of P4 → P3, keeping the old
  app as a live comparison through the recovery changes. Rejected, by the
  operator, on the condition that P2 gives good failure visibility: it keeps
  every cost above through P4, and does the refactor in a layout and toolchain
  about to change. It stays on record as the alternative.

## Consequences

- **Given up:** a live second scraper can catch a regression added only to the
  new app, which is exactly what P4's changes could add. (It can't catch a
  parser bug both share: the same code.)
- **What covers it instead:**
  - the frozen replay: byte-identical output against the old app's
    `goodreads.json`, frozen once on the fake Goodreads
    (`apps/scrape/fixtures/frozen-goodreads-*.json`), and the local reference
    run (`data/reference/`, 1,461 books, 2,937 pages), for every change that
    must not change output;
  - `TestClock` tests, first, for every change to recovery behaviour (retries,
    pauses, hold-backs, the cron);
  - `runs.log` (how each live run went) and `changes.log` (what it changed in
    the data), judged as runs come, as in P2;
  - the mirror's 48 h stale alarm, as a backstop.
- **Rollback,** during the rollback window only: the tag `old-scraper`, rebuilt
  from source (no old image is kept); the steps are on #109.
- A P4 change that alters behaviour gets its `TestClock` tests before it lands,
  and a few runs of `runs.log` after.
