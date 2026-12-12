# AGENTS.md

Canonical instructions for agents and humans. `CLAUDE.md` points here.

scrobble-books-data scrapes Goodreads reading data into
`data/scrape/goodreads.json`. A run with `--publish` uploads it to one public S3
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

The four acceptance checks come first, each for the changes it blesses:

- `bun run ci` — after every edit, before every commit, at the root (the only
  one): dprint, oxlint, markdownlint, `tsc`, `bun test` (on the fake Goodreads,
  against the frozen fixtures, no network), CUE
- `bun run e2e replay` — before every commit touching the app: the scraper
  offline on the scrape recording in `data/e2e/` must give an identical
  `goodreads.json`; no recording: say so, never skip it silently
- `bun run e2e record` — only when the owner asks: a full scrape of Goodreads
  that replaces the recording
- fetching, retries, the cron and change capture — tests on `TestClock` before
  the change lands, then judged after deploy on `runs.log` and `changes.log`
- `bun run fmt` — fix what it can when `ci` fails
- `docs/tooling.md` — every tool and setting, and how local, GitHub and VS Code
  agree: read it before changing any of them

## Layout

The root holds tooling, agent and docs files, the published `goodreads.json`
(git's copy of the S3 object, which no run writes), and every command:

- production in the `Justfile` (`just` lists them): the Docker recipes, the one
  way to operate `infra/scrape/compose.yaml`, and `just login`, on the host,
  outside any container;
- everything else in the root `package.json` (the app's has no scripts):
  `scraper` and `e2e` run Bun in `apps/scrape/` with the secrets' `--env-file`,
  so path arguments are relative to it.

```text
apps/scrape/          the scraper (below)
data/                 local, gitignored
  scrape/             the scraper's folder
  e2e/                the scrape recording (`bun run e2e record`)
infra/scrape/         the Docker deployment: compose.yaml, data/ (the scraper's
                      folder, mounted at the app's data/scrape/)
infra/s3/             the S3 bucket's scripts: the user runs them, agents never
secrets/              gitignored, mounted read-only in Docker: secrets/README.md
cue/                  the schema check for goodreads.json
docs/                 lasting reference: tooling.md, adr/, the schema, agents/
thoughts/             temporary: ARCHITECTURE.html (the brief), BACKLOG.md
```

- The app's runs write only to the scraper's folder: `goodreads.json`, `logs/`,
  `rejected/`, `runs.log` (one block per run), `changes.log` (one block per run,
  what changed book by book).
- `thoughts/ARCHITECTURE.html` — the architecture brief (draft): concepts,
  criteria, design axes; read it before changing the app's structure.
- `docs/adr/` — read the ones touching an area before changing it, and say so
  when a change contradicts one.

## The scraper

`apps/scrape/`, in Effect v4, the only scraper. Two entry points: `scraper`
(`run`, `cron`, `login`, in `src/main.ts`) and `e2e` (`record`, `replay`); each
command explains itself with `--help`, and every setting is in `src/config.ts`.
Read both before changing or running one.

- A run is one Bun process (apart from Chromium): the work (scrape, then
  publish) wrapped by change capture and the run record, at the top of
  `src/main.ts`; `cron` repeats it at each fire time, in the same process.
- The saved session `secrets/session/auth.json` is written only by `just login`,
  outside any container, and read by every run (why:
  `docs/adr/0002-auth-as-storage-state.md`). Agents run `just login` (and
  `scraper login`) with `--help` only.
- `src/change-capture/` imports nothing from the rest of the app (a test
  checks), so it can be removed with its line in `src/main.ts`.

### Code and tests

- Effect facts come from the installed version: `node_modules/effect/AGENTS.md`,
  `node_modules/effect/ai-docs/`, `node_modules/effect/src/`; migration notes in
  the `effect@4.2.0` clone at `~/.cache/effect-4.2.0`. These win over the
  `effect` skill and over memory.
- Tests run on `bun test`: write Effect tests with `effectTest`
  (`src/effect-test.ts`, scoped, on `TestClock`); the skill's `@effect/vitest`
  advice does not apply here.
- Relative imports end in `.ts`.
- The same-output tests compare against `fixtures/frozen-goodreads-*.json`, the
  old app's output frozen once on the fake Goodreads. Fixtures are never
  formatted, never edited by hand.

## Agent skills

- Issue tracker: GitHub Issues on `daneroo/scrobble-books-data`, via `gh`; see
  `docs/agents/issue-tracker.md`.
- Triage labels: the five default roles, each label equal to its role name; see
  `docs/agents/triage-labels.md`.
- Domain docs: single-context, root `GLOSSARY.md` + `docs/adr/`; see
  `docs/agents/domain.md`.
