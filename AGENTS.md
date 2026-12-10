# AGENTS.md

Canonical instructions for agents and humans. `CLAUDE.md` points here.

scrobble-books-data scrapes Goodreads reading data into
`data/scrape/goodreads.json`. `bun run publish` uploads it to one public S3
object; `mirror-scrape-s3.yml` commits that object to `main` as the root
`goodreads.json` when it changed, and fails when it is over 48 hours old.

## Git

- Development happens on a branch, never directly on `main`.
- The one exception: the mirror workflow commits the data (`Latest book data …`
  commits) straight to `main`, so `main` moves on its own.
- Commit or push only when the user asks for it at that moment, or when
  finishing a ticket (below). Open PRs or merge to `main` only when asked.

## Working on a ticket

- Start: the user types `/implement #N` on the ticket's branch.
- If a criterion needs the user (an approval, a hand check, a secret, a run),
  ask in the session.
- Finish, without asking:
  1. `bun run ci` passes
  2. commit, then push the branch
  3. comment on the ticket: each acceptance criterion, met or not, and how it
     was checked; list any human step still open
  4. close the ticket
- `thoughts/BACKLOG.md` holds only ideas no ticket covers.

## Quality

- `bun run ci` — after every edit, before every commit, at the root (the only
  one): format check (dprint), oxlint, markdownlint, `tsc` (TypeScript 7, with
  the Effect language service), `bun test` (the app's), CUE on the example file
- `bun run fmt` — fix formatting and the lint fixes it can when `ci` fails

## Layout

The root holds only tooling, agent and docs files, the published data
(`goodreads.json`, git's copy of the S3 object, which no run writes) and the
operator commands, which forward to the one app, `apps/scrape`.

The app's runs (scrape, cron, monitor) write only to `data/scrape/`: the repo's
`data/scrape/` locally, `infra/scrape/data/` in Docker (mounted at the app's
`data/scrape/`). `bun run login` writes only `secrets/session/`, outside any
container; `bun run reference` only the file it is given.

```text
data/                 local, gitignored
  scrape/             the scraper's folder (below)
  reference/          saved test pages
  archive/            scrape-old/logs/ (the old app's local logs)
infra/scrape/         the Docker deployment
  compose.yaml
  data/               the scraper's folder (below)
  archive/            scrape-old/logs/ (the old app's run logs) and compare.log
secrets/              gitignored, mounted read-only in Docker: secrets/README.md
  GOODREADS.env, S3.env
  session/            the saved session, auth.json, mode 700
```

The scraper's folder: `goodreads.json`, `logs/` and `rejected/` (kept across
runs, the last 100 each by default), `runs.log` and `changes.log` (never
pruned), `monitor/` (the "before" of `bun run monitor`).

The archive (`data/archive/`, `infra/scrape/archive/`): what the old app left
when it was retired (#109), its run logs (their names,
`scrape-until-<ISO>Z.log`, are the new app's too, hence `scrape-old/`) and the
`compare` service's `compare.log`. Outside the scraper's folder and any mount:
no app reads, writes or prunes it. The operator deletes it, once the rollback
window is accepted (P3.6).

Kept for a rollback, until the close-out (P3.6), read or written by nothing: the
old app's browser profiles (`secrets/browser-profile/`,
`infra/scrape/secrets/browser-profile/`). The old app is the tag `old-scraper`;
the rollback steps are on #109.

- `apps/scrape` — the scraper, in Effect, the one app of the bun workspace (its
  own `package.json` and scripts; the lockfile, toolchain, `ci` and workflow are
  the root's): read [The scraper](#the-scraper) below before changing or running
  it
- `cue/` — the schema check for the output, with an example:
  `check-goodreads.cue` (`goodreads.json`)
- `.github/workflows/` — `mirror-scrape-s3.yml` (at minute 40 of every second
  hour, and by hand: fetches the S3 object, fails when its `Last-Modified` is
  over 48 hours old or it fails its CUE check, commits it to `main` as
  `Latest book data <Last-Modified>` if it changed), `unit.yml` (CI:
  `bun run setup`, then `bun run ci`)
- Operator commands at the root, each forwarding to the app's script of the same
  name (run in `apps/scrape/`, so path arguments are relative to it), each with
  `--help`:
  - `bun run scrape` — the single entry point of the scraper
  - `bun run publish` (`bun run scrape --publish`) — after every passing run,
    changed or not, uploads `data/scrape/goodreads.json` to the S3 object (the
    key in `secrets/S3.env`); a failed run uploads nothing. The scraper never
    runs git
  - `bun run login` — the sign-in, outside any container; agents run only
    `--help`
  - `bun run cron` — monitor before, scrape, monitor diff at each fire time of
    `SCRAPE_SCHEDULE` (default minute 4 of every second hour, UTC)
  - `bun run monitor` — `before` / `diff`, appending to `changes.log`
  - `bun run reference` — the scraper offline on a saved run, byte for byte
- `bun run setup` — the app's `setup`: `bun install` (the whole workspace, one
  lockfile) and the pinned Playwright's Chromium (`--no-shell`), with
  `--with-deps` where `apt-get` exists (Docker, CI); never `bunx playwright`
- `infra/s3/` — scripts the user runs (`im-dan` AWS profile) to set up, check,
  show and tear down the S3 bucket and its write-only app user; setup writes
  `secrets/S3.env`; `verify.sh` overwrites the public object with the repo's
  `goodreads.json`. Agents never run setup or teardown
- `Justfile` — Docker only (the bun scripts are for local): `just docker-start`
  (builds and starts the service; refuses when `secrets/GOODREADS.env`,
  `secrets/S3.env` or `secrets/session/` is missing; creates
  `infra/scrape/data/`), `docker-logs`, `docker-stop`, `docker-pins` (the
  Dockerfile's images are pinned as `tag@sha256:…`, the tag the intent; it
  checks each against its tag, and says how to update); the one way to operate
  `infra/scrape/compose.yaml`; README.md's "Usage" points to it
- `infra/scrape/` — `compose.yaml`: one service, `scrape`, always on, its image
  `scrobble-scrape` from `apps/scrape/Dockerfile` (build context the repo root,
  an allowlist, `apps/scrape/Dockerfile.dockerignore`; on
  `oven/bun:1.4.4-debian`, Chromium and its libraries through `bun run setup`,
  cue copied from its image, each pinned as `tag@sha256`),
  `bun run cron --publish` in `apps/scrape/` hourly (`SCRAPE_SCHEDULE`
  `4 * * * *`, UTC). `/app` is the repo root. Two mounts: `secrets/` read-only
  at `/app/secrets/`, so the saved session is its folder `session/` (#102): the
  folder, not the file, so a new `bun run login`, renamed over `auth.json`,
  reaches the next scheduled run without a restart (why in `compose.yaml`); no
  profile, no copy. And `infra/scrape/data/` (gitignored) at the app's
  `data/scrape/`
- `docs/` — lasting reference:
  - `docs/tooling.md` — the toolchain (dprint, oxlint, markdownlint, TS 7,
    `bun run ci`, `unit.yml`, the VS Code setup): every tool, setting and file
    with its reason, and how local, GitHub and the editor agree; read it before
    changing any of them
  - `docs/adr/` — the lasting decisions (one implementation, auth as storage
    state); read the ones touching an area before changing it, and say so when a
    change contradicts one
  - `docs/goodreads-schema.html` — the `goodreads.json` schema, field by field
  - `docs/agents/` — how the agent skills use this repo (below)
- `thoughts/ROADMAP.html` — the plan of record, phases P0–P4 to one Effect
  scraper: read the phase named before grilling, speccing or ticketing it
- `thoughts/BACKLOG.md` — idea inbox; other `thoughts/` files are temporary
- `data/` — gitignored, volatile (outputs, logs, scratch)

## The scraper

`apps/scrape/`, in Effect v4; the only scraper since the old app was retired
(#109, tag `old-scraper`; why: `docs/adr/0001-one-implementation.md`). Goal and
plan: `thoughts/ROADMAP.html`. Paths here are from the root, except `src/` and
`fixtures/`, which are the app's; the app's scripts run in `apps/scrape/`, so
path arguments to them are relative to it.

A cron run is three child processes: `bun run monitor before` (the public S3
object as the "before"), `bun run scrape`, then `bun run monitor diff` with the
scrape's exit code. Two append-only logs in `data/scrape/`, never pruned, read
with `tail`: `runs.log`, one block per scrape (how it went), written by the
scraper; `changes.log`, one block per run that ended on its own (what changed in
the data, book by book), written by the monitor. The sign-in, `bun run login`,
outside any container, is the only writer of the saved session
`secrets/session/auth.json` (Playwright storage state), which every run reads,
locally and in Docker, and never writes; no browser profile (why:
`docs/adr/0002-auth-as-storage-state.md`).

### Code and tests

- Effect facts come from the installed version: `node_modules/effect/AGENTS.md`
  (Effect's `LLMS.md`), `node_modules/effect/ai-docs/`, the source in
  `node_modules/effect/src/`; migration notes in the `effect@4.2.0` clone at
  `~/.cache/effect-4.2.0`. These win over the `effect` skill and over memory.
- Tests run on `bun test`: write Effect tests with `effectTest`
  (`apps/scrape/src/effect-test.ts`, scoped, on `TestClock`); the skill's
  `@effect/vitest` advice does not apply here.
- Relative imports end in `.ts`.
- Code copied from the old app names its source as
  `old-scraper:apps/scrape/src/…` (read it with `git show`).
- No test runs the old app's code (#101). The same-output tests cmp against its
  `goodreads.json`, frozen once on the fake Goodreads
  (`src/testing/fake-goodreads.ts`): `fixtures/frozen-goodreads-1450.json` (the
  full list, `src/scrape.test.ts`) and `fixtures/frozen-goodreads-50.json` (its
  first 50 rows, `src/reference.test.ts`, on pages written under the old page
  names by `src/testing/saved-pages.ts`). Fixtures are byte for byte: never
  formatted (dprint skips `fixtures/`), never edited by hand.

### `bun run scrape`

`apps/scrape/src/main.ts`, `--help`: a real run, the old app's options and
defaults.

- The saved session `secrets/session/auth.json` (`src/session.ts`) is read
  before any request in a fresh headless Chromium through the browser seam
  (`src/browser.ts`; tests use `src/testing/fake-browser.ts`, no test touches
  the file) and never written; missing or signed out, the run fails as signed
  out (run `bun run login`). `GOODREADS_USER` comes from
  `secrets/GOODREADS.env`, the S3 key from `secrets/S3.env`.
- It writes `data/scrape/goodreads.json` (never the root `goodreads.json`),
  pages with `--save-pages` in `data/scrape/pages/`, one log per run in
  `data/scrape/logs/` (the last `SCRAPE_LOGS_KEPT`, default 100, kept).
- `runs.log`: every run appends one block to `data/scrape/runs.log`
  (`src/runs-log.ts`, called only from the run log layer `src/run-log.ts`;
  append-only, never pruned), also logged, so stdout and the run's log end with
  the same lines: start → end (UTC), `PASS`, `FAIL` or `STOPPED` (SIGINT,
  SIGTERM), time, books written, `published`, `not published` or
  `upload failed: <reason>`; `attempts` by outcome; `requests` (first try,
  retried ok, out of attempts); `pauses` by cause, time paused, `Retry-After`
  hold-backs and time held; `session` (first read, checks after pauses; shown
  even when the run ended before any request); the latency table (p50, p95, max
  per stage, in seconds); on `FAIL`, its `failure` and the `rejected` page kept
  for it, if any. Each count is an Effect metric (`src/monitoring.ts`), updated
  where the request policy, the session, the output, the rejected pages or the
  run decides it. A line with no data is left out; a value's line breaks and
  other control characters are escaped (`\n`), so each line stays one line.
- A `scrape.log` left in `logs/` by a run that did not end gets a `DID NOT END`
  block (its start, last write, last line) from the next run, before that log is
  archived as `-interrupted`; a `runs.log` that cannot be written is said, its
  block logged all the same, and never stops a run.
- Every rejected page (a 200 that is not a usable page: unknown, signed out, or
  a WAF challenge) has its body written to
  `data/scrape/rejected/<ISO time>-<kind>-<page>.html`
  (`src/rejected-pages.ts`), outside `pages/` and kept across runs, the last
  `SCRAPE_REJECTED_KEPT` (default 100); the run's log names each. Non-200 bodies
  stay unread.
- `--publish` (#95): after every passing run, changed or not, uploads that file
  to the public S3 object (`src/publisher.ts`); a failed run uploads nothing, a
  failed upload fails the run.

### Settings

Every number comes from the environment, documented in `src/config.ts`
(`SCRAPE_CONCURRENCY`, `SCRAPE_RATE`, …, `SCRAPE_LOGS_KEPT`,
`SCRAPE_REJECTED_KEPT`). `-c` or `--rate`, when given, wins over
`SCRAPE_CONCURRENCY` or `SCRAPE_RATE`, which win over the defaults (3, 6);
`cron` passes its child only the flags it was given. Every `Retry-After` holds
back every request until the server's time, during a pause and after it; one
over 60 s pauses for the longer of 80 s and the asked wait, or fails the run if
that cannot end before the next scheduled run.

### `bun run login`

`apps/scrape/src/login.ts`, `--help`: the sign-in, outside any container, on any
machine with a screen; the only writer of the session folder `secrets/session/`
(mode 700; files mode 600; `auth.json` the saved session).

- It checks `auth.json` headless, as a run reads it: signed in, "signed in,
  nothing to do", exit 0, no browser; challenged or anything else it cannot
  tell, exit 1, no browser.
- Signed out or missing: a visible Chromium at the home page (`signIn` in
  `src/browser.ts`), preloaded with the old `auth.json` if any, until its window
  is closed. The storage state (IndexedDB included; if the browser quit or
  crashed first, the last in-memory snapshot: cookies, taken after every page
  load and every 5 s, with the old file's origins) is saved as
  `auth.<UTC time>-pending.json`, checked headless, renamed by what it shows
  (`-signed-in`, `-signed-out`, `-waf-challenge`…), and only signed in renamed
  to `auth.json` (atomic); otherwise kept as a failed file, the last 5 kept.
- It prints the status only, never the session; exit 0 signed in or out, 1 when
  a check could not tell or the sign-in failed.
- Agents never run `login` itself, only `--help`; tests use a temp folder and
  the fake browser.

### `bun run cron`

`apps/scrape/src/cron.ts`, `--help`: a run at each fire time of
`SCRAPE_SCHEDULE` (default minute 4 of every second hour, UTC; hourly in
Docker), no run at start.

- A run is three child processes (`ChildRun`, by name: `scrape` or `monitor`):
  `bun run monitor before`, `bun run scrape` with the cron's options, then
  `bun run monitor diff <exit code>`, only if the scrape ended on its own (pass
  or fail). Each step's start and end (exit code, time taken) is logged, and the
  run's end or stop.
- A monitor step is limited to 60 s (`MONITOR_LIMIT`; then SIGTERM, SIGKILL 10 s
  later); its failure, non-zero exit or stop is logged and the run goes on.
- A fire time during a run, in any step, is logged and, by `SCRAPE_OVERRUN`,
  skipped (`postpone`, the default) or stops the run for a new one (`stop`);
  SIGTERM stops the child (SIGTERM to its process group, waited for), then the
  cron (exit 130). A stopped run gets no diff: the next run's covers its
  changes.
- Scrape and monitor as separate Bun processes is today's shape (roadmap D5,
  P4).
- Tests: `src/cron.test.ts`, a fake `ChildRun` on the test clock, and one real
  process (`src/testing/cron-driver.ts`, its children `cron-child.ts` and
  `cron-monitor.ts`).

### `bun run monitor`

`apps/scrape/src/monitor/`, `--help` (which fetches nothing): what each run
changed (the cron runs it around each scrape), one block per run appended to
`data/scrape/changes.log` (append-only, never pruned).

- Its own directory, importing nothing from the rest of the app (a test checks),
  the data plain JSON keyed by `id` (`src/monitor/changes.ts`): removing it is
  that directory and its parts of the cron (`src/cron.ts`: the `monitor` child
  and its two steps, and their tests).
- `before` deletes `data/scrape/monitor/before.json`, then takes the "before"
  from `beforeSource` (`src/monitor/monitor.ts`, the one function that chooses
  it, its doc comment why: the public S3 object by an anonymous GET,
  `MONITOR_BEFORE_URL`, default the mirror's object, at most 30 s) into it,
  where it came from (`S3 <Last-Modified>`, or why it failed) in
  `before.meta.json`; a failed fetch or a document that is not a list of entries
  with an `id` keeps no `before.json` and exits 1.
- `diff <exit-code>` appends `scrape failed (exit N): no new data`,
  `no before: <why>`, `no changes`, or the block: header (time, the before's
  source, book counts), `WARN:` lines (more than 10 added or removed, one field
  changed on more than 50 books; also logged as warnings, never stopping
  anything), `+`, `~` with each changed field (`old → new`; a list, an object or
  a string over 80 characters as its JSON's length) in the new file's order,
  then `-`, then `order: N moved` (the books outside a longest common
  subsequence of the two orders, 1-based positions); line breaks and other
  control characters in titles and short values escaped (`\n`). Then, whatever
  its block, `diff` deletes `before.json` and `before.meta.json`, so a diff with
  no `before` since says no before, never reusing an old one.
- Tests: `src/monitor/monitor.test.ts`, on a temp data directory with a fake
  "before" source.

### `bun run reference`

`bun run reference <dir> <out>`: the app offline on a saved run (`<dir>/pages/`
as `--save-pages` leaves `data/scrape/pages/`, and that run's
`<dir>/goodreads.json`), writing `<out>`, then `cmp`; exits 1 unless
byte-identical. The reference run is `data/reference/` (local only), checked
with
`bun run reference ../../data/reference ../../data/reference/offline/goodreads.json`
(paths relative to `apps/scrape/`).

## Agent skills

### Issue tracker

GitHub Issues on `daneroo/scrobble-books-data`, via the `gh` CLI. See
`docs/agents/issue-tracker.md`.

### Triage labels

The five default roles, each label string equal to its role name. See
`docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`, created lazily. See
`docs/agents/domain.md`.
