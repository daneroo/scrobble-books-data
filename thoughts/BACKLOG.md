# BACKLOG

The file stays; its content is temporary. An item is deleted once done or
dropped, promoted to a GitHub issue, or refined into `docs/`.

## Architecture observations

Unvetted: what was seen in the code, not moves. They feed the design axes of
`thoughts/ARCHITECTURE.html`; none is worked on its own until its axis is
decided.

- [ ] processes — a cron run is four Bun processes (`cron.ts` starts
      `monitor before`, `scrape`, `monitor diff` through `package.json`
      scripts); state passes through `monitor/before.json` and exit codes;
      secrets come from `package.json`'s `--env-file`. Axes A (composition), G
      (entry and settings).
- [ ] run-outcome — how a run ended is written to global metrics, then read back
      by string attributes in the logger layer's finalizer to build `runs.log`;
      finalizer order carries meaning. Axes A (composition), E (records).

## Ideas

Not covered by a ticket or a climb candidate.

- [ ] canonical-data-split — research the eventual shape of the canonical data:
      one `goodreads.json`, vs. separate book, user and progress files, vs. one
      file per book; file format (e.g. CBOR); dropping unused fields.
- [ ] consumers — the scrobbleCast site: use fractional ratings and progress
      from `goodreads.json`; handle the `did-not-finish` shelf.
- [ ] incremental-scrape — stop a run early once no more entries have been
      updated, against a reference data set (perhaps a database); it would make
      the raw pages on disk moot.
- [ ] update-order — a count in `runs.log` of adjacent entries whose
      `userUpdatedAt` is out of the file's order (the list's, by Goodreads'
      "date updated"); ~45 expected (2026-11-21); a jump means Goodreads changed
      something.
- [ ] schedule — back from hourly to every 2 hours (P3's D8: hourly to gather
      observations faster).
- [ ] shared-tooling — one shared source for the tooling configs (dprint,
      markdownlint, tsconfig, oxlint, VS Code settings) that each repo's stubs
      extend, perhaps with the CI assembly (prosodio has a similar idea). And
      `.config/` instead of the root: tested 2026-12-10, dprint 0.66.1 and
      0.66.3 apply `excludes` from `.config/` only as `../` patterns, against
      its docs; markdownlint-cli2 works there with `--config`.
