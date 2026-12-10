# AGENTS.md — scrape-fx

The scraper rewritten in Effect v4, in `apps/scrape-fx/`, beside `apps/scrape`. Goal and plan:
`../../thoughts/ROADMAP.html`.

- Independent project: its own `package.json`, `bun.lock`, tsconfig, lint and
  `ci`, following Effect's own tooling (TypeScript 7, `@effect/tsgo`, oxlint,
  dprint). Code it needs from `apps/scrape` is copied in, never imported.
- Effect facts come from the installed version: `node_modules/effect/AGENTS.md`
  (Effect's `LLMS.md`), `node_modules/effect/ai-docs/`, the source in
  `node_modules/effect/src/`; migration notes in the `effect@4.2.0` clone at
  `~/.cache/effect-4.2.0`. These win over the `effect` skill and over memory.
- Tests run on `bun test`: write Effect tests with `effectTest`
  (`src/effect-test.ts`, scoped, on `TestClock`); the skill's `@effect/vitest`
  advice does not apply here.
- Relative imports end in `.ts`.
- `bun run ci` here after every edit; `bun run fmt` fixes formatting.
- `bun run reference <dir> <out>`: the new app offline on a saved old-app run
  (`<dir>/pages/` as `--save-pages` leaves `data/scrape/pages/`, and that
  run's `<dir>/goodreads.json`), writing `<out>`, then `cmp`; exits 1 unless
  byte-identical. The reference run is `../../data/reference/` (local only),
  checked with
  `bun run reference ../../data/reference ../../data/reference/offline/goodreads.json`.
- No test runs the old app's code (#101). The same-output tests cmp against
  its `goodreads.json`, frozen once on the fake Goodreads
  (`src/testing/fake-goodreads.ts`): `fixtures/frozen-goodreads-1450.json`
  (the full list, `src/scrape.test.ts`) and `fixtures/frozen-goodreads-50.json`
  (its first 50 rows, `src/reference.test.ts`, on pages written under the old
  page names by `src/testing/saved-pages.ts`). Fixtures are byte for byte:
  never formatted (dprint skips `fixtures/`), never edited by hand.
- `bun run scrape` (`src/main.ts`, `--help`): a real run, the old app's options
  and defaults; the saved session `../../secrets/scrape-fx/auth.json`
  (Playwright storage state, `src/session.ts`), read before any request in a
  fresh headless Chromium through the browser seam (`src/browser.ts`; tests
  use `src/testing/fake-browser.ts`, no test touches the file) and never
  written; missing or signed out, the run fails as signed-out (run
  `bun run login` in `apps/scrape-fx/`); no browser profile;
  `GOODREADS_USER` from `secrets/GOODREADS.env`, the S3 key from
  `secrets/S3.env`; writes
  `../../data/scrape-fx/goodreads.json` (never the repo's), pages with
  `--save-pages` in `../../data/scrape-fx/pages/`, one log per run in
  `../../data/scrape-fx/logs/` (the last `SCRAPE_LOGS_KEPT`, default 100,
  kept). Every run appends one block to `../../data/scrape-fx/runs.log`
  (`src/runs-log.ts`, called only from the run log layer `src/run-log.ts`;
  append-only, never pruned), also logged, so stdout and the run's log end
  with the same lines: start → end (UTC), `PASS`, `FAIL` or `STOPPED`
  (SIGINT, SIGTERM), time, books written, `published`, `not published` or
  `upload failed: <reason>`; `attempts` by outcome; `requests` (first try,
  retried ok, out of attempts); `pauses` by cause, time paused, `Retry-After`
  hold-backs and time held; `session` (first read, checks after pauses; shown
  even when the run ended before any request); the
  latency table (p50, p95, max per stage, in seconds); on `FAIL`, its
  `failure` and the `rejected` page kept for it, if any. Each count is an
  Effect metric (`src/monitoring.ts`), updated where the request policy, the
  session, the output, the rejected pages or the run decides it. A line
  with no data is left out; a value's line breaks and other control
  characters are escaped (`\n`), so each line stays one line. A `scrape.log` left in `logs/` by a run that did not end gets a
  `DID NOT END` block (its start, last write, last line) from the next run,
  before that log is archived as `-interrupted`; a `runs.log` that cannot
  be written is said, its block logged all the same, and never stops a run. Every rejected page (a
  200 that is not a usable page: unknown, signed out, or a WAF challenge)
  has its body written to
  `../../data/scrape-fx/rejected/<ISO time>-<kind>-<page>.html`
  (`src/rejected-pages.ts`), outside `pages/` and kept across runs, the last
  `SCRAPE_REJECTED_KEPT` (default 100); the run's log names each. Non-200
  bodies stay unread. `--publish` (#95): after every passing run, changed or
  not, uploads that file to the old app's S3 object (`src/publisher.ts`); a
  failed run uploads nothing, a failed upload fails the run.
- `bun run login` (`src/login.ts`, `--help`): the sign-in, outside any
  container, on any machine with a screen; the only writer of the session
  folder `../../secrets/scrape-fx/` (mode 700; files mode 600; `auth.json`
  the saved session). It checks `auth.json` headless, as a run reads it:
  signed in, "signed in, nothing to do", exit 0, no browser; challenged or
  anything else it cannot tell, exit 1, no browser. Signed out or missing: a
  visible Chromium at the home page (`signIn` in `src/browser.ts`), preloaded
  with the old `auth.json` if any, until its window is closed; the storage
  state (IndexedDB included; if the browser quit or crashed first, the last
  in-memory snapshot: cookies, taken after every page load and every 5 s,
  with the old file's origins) is saved as `auth.<UTC time>-pending.json`,
  checked headless, renamed by what it shows (`-signed-in`, `-signed-out`,
  `-waf-challenge`…), and only signed in renamed to `auth.json` (atomic);
  otherwise kept as a failed file, the last 5 kept. Prints the status only,
  never the session; exit 0 signed in or out, 1 when a check could not tell
  or the sign-in failed.
  Agents never run `login` itself, only `--help`; tests use a temp folder and
  the fake browser. The old app's `bun run login` (root) is separate.
- Settings: every number from the environment, documented in `src/config.ts`
  (`SCRAPE_CONCURRENCY`, `SCRAPE_RATE`, …, `SCRAPE_LOGS_KEPT`,
  `SCRAPE_REJECTED_KEPT`). `-c` or `--rate`, when given, wins over
  `SCRAPE_CONCURRENCY` or `SCRAPE_RATE`, which win over the defaults (3, 6);
  `cron` passes its child only the flags it was given. Every `Retry-After`
  holds back every request until the server's time, during a pause and after
  it; one over 60 s pauses for the longer of 80 s and the asked wait, or fails
  the run if that cannot end before the next scheduled run.
- `bun run cron` (`src/cron.ts`, `--help`): a run at each fire time of
  `SCRAPE_SCHEDULE` (default minute 4 of every second hour, UTC), no run at
  start. A run is three child processes (`ChildRun`, by name: `scrape` or
  `monitor`): `bun run monitor before`, `bun run scrape` with the cron's
  options, then `bun run monitor diff <exit code>`, only if the scrape ended
  on its own (pass or fail). Each step's start and end (exit code, time
  taken) is logged, and the run's end or stop. A monitor step is limited to
  60 s (`MONITOR_LIMIT`; then SIGTERM, SIGKILL 10 s later); its failure,
  non-zero exit or stop is logged and the run goes on. A fire time during a
  run, in any step, is logged and, by `SCRAPE_OVERRUN`, skipped (`postpone`,
  the default) or stops the run for a new one (`stop`); SIGTERM stops the
  child (SIGTERM to its process group, waited for), then the cron (exit 130).
  A stopped run gets no diff: the next run's covers its changes. Scrape and
  monitor as separate Bun processes is today's shape (roadmap D5, P4). Tests:
  `src/cron.test.ts`, a fake `ChildRun` on the test clock, and one real
  process (`src/testing/cron-driver.ts`, its children `cron-child.ts` and
  `cron-monitor.ts`).
- `bun run monitor` (`src/monitor/`, `--help`, which fetches nothing): what
  each run changed (the cron runs it around each scrape), one block per run
  appended to `../../data/scrape-fx/changes.log` (append-only, never
  pruned). Its own directory, importing nothing from the rest of scrape-fx
  (a test checks), the data plain JSON keyed by `id`
  (`src/monitor/changes.ts`): removing it is that directory and its parts of
  the cron (`src/cron.ts`: the `monitor` child and its two steps, and their
  tests). `before` deletes
  `../../data/scrape-fx/monitor/before.json`, then takes the "before" from
  `beforeSource` (`src/monitor/monitor.ts`, the one function that chooses
  it, its doc comment why: the public S3 object by an anonymous GET,
  `MONITOR_BEFORE_URL`, default the mirror's object, at most 30 s) into it,
  where it came from (`S3 <Last-Modified>`, or why it failed) in
  `before.meta.json`; a failed fetch or a document that is not a list of
  entries with an `id` keeps no `before.json` and exits 1. `diff <exit-code>`
  appends `scrape failed (exit N): no new data`, `no before: <why>`,
  `no changes`, or the block: header (time, the before's source, book counts),
  `WARN:` lines (more than 10 added or removed, one field changed on more
  than 50 books; also logged as warnings, never stopping anything), `+`, `~`
  with each changed field (`old → new`; a list, an object or a string over
  80 characters as its JSON's length) in the new file's order, then `-`,
  then `order: N moved` (the books outside a longest common subsequence of
  the two orders, 1-based positions); line breaks and other control
  characters in titles and short values escaped (`\n`). Then, whatever its
  block, `diff` deletes `before.json` and `before.meta.json`, so a diff with
  no `before` since says no before, never reusing an old one. Tests: `src/monitor/monitor.test.ts`, on
  a temp data directory with a fake "before" source.
- Docker (#90): `Dockerfile` (build context the repo root, allowlist
  `Dockerfile.dockerignore`; the old image's pins and Chromium), the service
  `scrape-fx` in `../../infra/scrape/compose.yaml`: `bun run cron --publish`
  (`S3.env` read-only), an hour after the old app (`SCRAPE_SCHEDULE`
  `4 1-23/2 * * *`); `/app` is the repo root, so `data/scrape-fx/` is
  `../../infra/scrape/data/scrape-fx/` on the host (rejected pages in its
  `rejected/`). The session is the saved session, `../../secrets/scrape-fx/`
  mounted read-only at `/app/secrets/scrape-fx/` (#102): the folder, not the
  file, so a new `bun run login`, renamed over `auth.json`, reaches the next
  scheduled run without a restart; no profile, no copy. Sign-in stays outside
  any container (the image keeps its GUI base until P3). Beside it, the temporary
  `compare` service (`../compare/`, on this image) appends a diff of the two
  apps' `goodreads.json` to `../../infra/scrape/data/compare/compare.log`
  whenever either changes. Operated through the root `Justfile`:
  `just docker-start`, `docker-logs`, `docker-stop` (every service).
