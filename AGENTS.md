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

- `bun run ci` — after every edit, before every commit, at the root and in
  `apps/scrape/` (its own, until P3's toolchain change). The root's: format
  check (Prettier), ESLint, markdownlint, `tsc`, CUE on the example files; the
  app's: `apps/scrape/AGENTS.md`
- `bun run fmt` — fix formatting when `ci` fails (in the same folder)

## Layout

The root holds only tooling, agent and docs files, the published data
(`goodreads.json`, git's copy of the S3 object, which no run writes) and the
operator commands, which forward to the one app, `apps/scrape`.

The app writes only to `data/scrape/`: the repo's `data/scrape/` locally,
`infra/scrape/data/` in Docker (mounted at the app's `data/scrape/`).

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

- `apps/scrape` — the scraper, in Effect, an independent project (its own
  lockfile, tooling, `ci` and workflow `unit-fx.yml`; the root tools leave it
  out): see `apps/scrape/AGENTS.md`. Its own toolchain (TypeScript 7, oxlint,
  dprint) because ESLint (typescript-eslint) cannot run on TypeScript 7, the
  root's linter. Its cron's run is three child processes:
  `bun run monitor before` (the public S3 object as the "before"),
  `bun run scrape`, then `bun run monitor diff` with the scrape's exit code. Two
  append-only logs in `data/scrape/`, never pruned, read with `tail`:
  `runs.log`, one block per scrape (how it went: outcome, publish, attempts,
  requests, pauses, session, latency), written by the scraper; `changes.log`,
  one block per run that ended on its own (what changed in the data, book by
  book), written by the monitor (`src/monitor/`). Its sign-in: `bun run login`,
  outside any container, the only writer of the saved session
  `secrets/session/auth.json` (Playwright storage state), which every run reads,
  locally and in Docker, and never writes; no browser profile
- `cue/` — the schema check for the output, with an example:
  `check-goodreads.cue` (`goodreads.json`)
- `.github/workflows/` — `mirror-scrape-s3.yml` (at minute 40 of every second
  hour, and by hand: fetches the S3 object, fails when its `Last-Modified` is
  over 48 hours old or it fails its CUE check, commits it to `main` as
  `Latest book data <Last-Modified>` if it changed), `unit.yml` (CI: the root's
  `bun run ci`), `unit-fx.yml` (CI: the app's `bun run ci`)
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
- `bun run setup` — `bun install` at the root, then the app's `setup`:
  `bun install` and the pinned Playwright's Chromium (`--no-shell`), with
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
  `scrobble-scrape` from `apps/scrape/Dockerfile` (on `oven/bun:1.4.4-debian`;
  build context an allowlist, `apps/scrape/Dockerfile.dockerignore`),
  `bun run cron --publish` in `apps/scrape/` hourly (`SCRAPE_SCHEDULE`
  `4 * * * *`, UTC). Two mounts: `secrets/` read-only (the saved session's
  folder, not its file: why in `compose.yaml`) and `infra/scrape/data/`
  (gitignored) at the app's `data/scrape/`
- `docs/` — lasting reference (agents, ADRs)
- `docs/goodreads-schema.html` — the `goodreads.json` schema, field by field
- `thoughts/ROADMAP.html` — the plan of record, phases P0–P4 to one Effect
  scraper: read the phase named before grilling, speccing or ticketing it
- `thoughts/BACKLOG.md` — idea inbox; other `thoughts/` files are temporary
- `data/` — gitignored, volatile (outputs, logs, scratch)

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
