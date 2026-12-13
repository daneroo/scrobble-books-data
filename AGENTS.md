# scrobble-books-data

## Quality

- Run `bun run ci` at the root after every edit and before every commit. Use
  `bun run fmt` for autofixes when CI fails.
- Before app commits, run `bun run e2e replay`. Require identical JSON. Report a
  missing recording.
- For fetching, retries, cron or change capture, test with `TestClock` before
  landing. Check `runs.log` and `changes.log` after deployment.

## Git, tickets and T3 Code

- Develop on branches. Only the mirror commits directly to `main`. Commit or
  push only on explicit request or to finish a ticket. PRs and merges require
  explicit requests.
- `/grill-with-docs` clarifies decisions → `/to-spec` creates the parent GitHub
  issue → `/to-tickets` creates child issues with acceptance criteria.
- In T3 Code use
  [`/t3-implement-spec`](.agents/skills/t3-implement-spec/SKILL.md) instead of
  `/implement-spec`. The coordinator thread runs one implementer thread per
  ticket (`/implement #N`), one at a time, and reports back to the owner. One
  spec branch, no worktrees. `/code-review` may run reviewers in parallel.
- Ask for required human steps during implementation. After checks pass, commit
  and push. Update the ticket’s original checklist. Tick only verified criteria.
  Comment with evidence for each result. Leave pending checks and accepted
  exceptions unticked and explain them before closing the ticket.
- Use `gh` on `daneroo/scrobble-books-data`. See
  [issues](docs/agents/issue-tracker.md) and
  [labels](docs/agents/triage-labels.md).

## Running the scraper

- **Production** runs `cron --publish` in Docker. Operate it only via the
  Justfile. Never run `infra/s3/` scripts.
- **Local** runs on the host. Treat the account rate limit as shared across
  hosts. Schedule live scrapes and recordings between production runs.
  `e2e record` replaces the recording and requires an owner request.
  `e2e replay` is offline.
- Only the owner signs in. Agents run `just login` or `scraper login` with
  `--help` only.
- Run [commands](README.md#usage) from the root. Before running or changing
  `scraper` or `e2e`, read the command’s `--help` and
  `apps/scrape/src/config.ts`. Path arguments resolve from `apps/scrape/`.

## When changing code

- Read relevant [ADRs](docs/adr/) and flag conflicts. Use
  [glossary](GLOSSARY.md) terms. See [domain docs](docs/agents/domain.md).
- Before structural changes read
  [the brief](thoughts/ARCHITECTURE-opus-5.5.html). Before tooling changes read
  [tooling](docs/tooling.md).
- For Effect v4, use `AGENTS.md`, `ai-docs/` and `src/` in
  `apps/scrape/node_modules/effect/` over skills or memory. Migration notes live
  in `~/.cache/effect-4.2.0`. Use `effectTest` with `bun test`.
- End relative imports in `.ts`. Keep `apps/scrape/src/change-capture/` free of
  imports from the rest of the app. Never format or hand-edit fixtures.
