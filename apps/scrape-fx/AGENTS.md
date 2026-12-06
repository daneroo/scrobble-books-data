# AGENTS.md — scrape-fx

The scraper rewritten in Effect v4, in `apps/scrape-fx/`, beside `apps/scrape`. Goal and criteria:
`../../thoughts/effect-rewrite-criteria.md`.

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
  byte-identical. The reference run is `../../data/reference/`, checked with
  `bun run reference ../data/reference ../data/reference/offline/goodreads.json`.
- `bun run scrape` (`src/main.ts`, `--help`): a real run, the old app's options
  and defaults; the session `bun run login` saved (`secrets/browser-profile/`),
  `GOODREADS_USER` from `secrets/GOODREADS.env`, the S3 key from
  `secrets/S3.env`; writes
  `../../data/scrape-fx/goodreads.json` (never the repo's), pages with
  `--save-pages` in `../../data/scrape-fx/pages/`, one log per run in
  `../../data/scrape-fx/logs/` (last 100 kept). `--publish` (#95): after every
  passing run, changed or not, uploads that file to the old app's S3 object
  (`src/publisher.ts`); a failed run uploads nothing, a failed upload fails
  the run.
- `bun run cron` (`src/cron.ts`, `--help`): runs `bun run scrape`, the same
  options, as a child process at each fire time of `SCRAPE_SCHEDULE` (default
  minute 4 of every second hour, UTC), no run at start; a fire time during a
  run is logged and, by `SCRAPE_OVERRUN`, skipped (`postpone`, the default) or
  stops the run for a new one (`stop`); SIGTERM stops the child (SIGTERM to its
  process group, waited for), then the cron (exit 130).
- Docker (#90): `Dockerfile` (build context the repo root, allowlist
  `Dockerfile.dockerignore`; the old image's pins and Chromium), the service
  `scrape-fx` in `../../infra/scrape/compose.yaml`: `bun run cron --publish`
  (`S3.env` read-only), an hour after the old app (`SCRAPE_SCHEDULE`
  `4 1-23/2 * * *`); `/app` is the repo root, so `data/scrape-fx/` is
  `../../infra/scrape/data/scrape-fx/` on the host, and the session is a copy of
  the old container's profile, `../../infra/scrape/secrets/browser-profile-fx/`
  (`just docker-fx-profile`), never the live one. Beside it, the temporary
  `compare` service (`../compare/`, on this image) appends a diff of the two
  apps' `goodreads.json` to `../../infra/scrape/data/compare/compare.log`
  whenever either changes. Operated through the root `Justfile`:
  `just docker-start`, `docker-logs`, `docker-stop` (every service).
