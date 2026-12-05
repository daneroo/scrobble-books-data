# AGENTS.md — scrape-fx

The scraper rewritten in Effect v4, beside `apps/scrape`. Goal and criteria:
`../thoughts/effect-rewrite-criteria.md`.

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
  byte-identical. The reference run is `../data/scrape-fx/reference/`.
- `bun run scrape` (`src/main.ts`, `--help`): a real run, the old app's options
  and defaults; the session `bun run login` saved (`secrets/browser-profile/`),
  `GOODREADS_USER` from `secrets/GOODREADS.env`; writes
  `../data/scrape-fx/goodreads.json` (never the repo's), pages with
  `--save-pages` in `../data/scrape-fx/pages/`, one log per run in
  `../data/scrape-fx/logs/` (last 100 kept). `--publish` fails at once until
  the upload is built (#91).
- `bun run cron` (`src/cron.ts`, `--help`): runs `bun run scrape`, the same
  options, as a child process at each fire time of `SCRAPE_SCHEDULE` (default
  minute 4 of every second hour, UTC), no run at start; a fire time during a
  run is logged and, by `SCRAPE_OVERRUN`, skipped (`postpone`, the default) or
  stops the run for a new one (`stop`); SIGTERM stops the child (SIGTERM to its
  process group, waited for), then the cron (exit 130).
- `bun run compare <old> <new>` (`src/compare.ts`): two `goodreads.json`, each
  a file or a URL (the old app's latest is its public S3 object,
  `https://im-scrobble-books.s3.amazonaws.com/goodreads.json`), each shown
  with when it was written (mtime, `Last-Modified`); `cmp`'s first differing
  byte, then book by book (by `id`): added, removed, changed fields
  (`field: old -> new`), and how many moved. Exits 0 only when byte-identical.
- Docker (#90): `Dockerfile` (build context the repo root, allowlist
  `Dockerfile.dockerignore`; the old image's pins and Chromium), the service
  `scrape-fx` in `../infra/scrape/compose.yaml`: `bun run cron`, never
  `--publish`, an hour after the old app (`SCRAPE_SCHEDULE`
  `4 1-23/2 * * *`); `/app` is the repo root, so `../data/scrape-fx/` is
  `../infra/scrape/data-fx/` on the host, and the session is a copy of the old
  container's profile, `../infra/scrape/secrets/browser-profile-fx/`
  (`just docker-fx-profile`), never the live one.
  Operated only through the root `Justfile`: `just docker-fx-start`,
  `docker-fx-logs`, `docker-fx-stop`. Its latest against the old app's:
  `bun run compare https://im-scrobble-books.s3.amazonaws.com/goodreads.json ../infra/scrape/data-fx/goodreads.json`
