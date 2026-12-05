# Draft: hill climb from two implementations

Draft of the spec that follows the merge of `effect-rewrite` to `main`, agreed
in outline on 2026-12-05. Not a spec yet: it is grilled first (with the docs),
then written as one.

Sequence before it: close #57, #67, #81, #90, #91, #92 (done); the layout ticket
(both apps and `compare` under `apps/`); the merge to `main`.

## Principle

- One implementation evolves, the other stays fixed as the reference: the old
  app (`apps/scrape`) is frozen, `scrape-fx` climbs.
- Two implementations and `compare.log` are the correctness check: after every
  step, `compare.log` keeps saying `same`, apart from upstream changes.
- Small steps, one ticket at a time, each diff small enough for the owner to
  read in about 10 minutes (that is also how Effect is learned).
- Cross-cutting changes (layout, monitoring) are designed and written down
  before any ticket.

## Layout (from the layout ticket)

```text
apps/scrape/      old app (root toolchain, TS 6, ESLint)
apps/scrape-fx/   new app (own toolchain, TS 7, oxlint;
                  independent: ESLint cannot run on TS 7)
apps/compare/     compare (root toolchain)
data/<app>/       local outputs and logs
infra/scrape/data/<app>/   the same, in Docker
```

## Tickets (in order)

1. `scrape-fx` publishes `goodreads.json` to the same S3 path as the old app:
   the upload ported from `apps/scrape/src/upload.ts` and tested with a fake
   upload; `S3.env` mounted read-only; `--publish` in compose. No bucket policy
   change (same key, same write-only user). Compare stays local; no S3 compare.
2. The comparison continues after the merge (what #90 started): `compare`
   running, every difference explained.

Risk accepted by the owner: a wrong file from `scrape-fx` reaches the one client
(the Scrobblecast web app) before compare flags it. Each publish replaces the
whole file and carries no state, so the next good run, at most an hour later,
fixes it.

## Later (no tickets until reached)

- Delete inherited behaviours, one at a time, the owner deciding each: the
  child-process cron, the stop-or-postpone setting and its skip log (#81 user
  stories 18, 24, 25), the throttle thresholds, and others.
- Use Effect properly: per machinery file, which Effect feature replaces it and
  what goes away; each replacement its own step. `thoughts/research/` mapped the
  old app one for one; this asks what Effect makes unnecessary.
- Learning: small diffs the owner reads or writes.
