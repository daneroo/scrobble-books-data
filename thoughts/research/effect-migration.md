# Method for building `scrape-fx` from `apps/scrape`

Research, 2026-12-04. Every claim is marked **fetched** (a link or command I
fetched or read myself), **run** (tried in `/tmp/fx-mig-exp`, Effect 4.2.0 from
`scrape-fx/node_modules`, `bun` 1.4.5, `effect-tsgo tsc`), or **unverified**.
Opinions are labelled **opinion**. Local paths: `node_modules/effect/…` means
`scrape-fx/node_modules/effect/…`; "the clone" is `~/.cache/effect-4.2.0`.

## Summary

- No source, official or not, covers our case: a rewrite beside a live app, with
  a byte-identical output as the oracle. Effect's own docs only say how to
  bridge Effect into non-Effect code (`ManagedRuntime`); nothing on order.

  > Review: **fetched**. Live old/new equality checks have precedents. The exact
  > Effect and byte-level recipe remains **unverified**.
  > [Stripe's production migration](https://stripe.com/blog/online-migrations)

- The one detailed adoption guide (Effect 4 Handbook, third-party, audited
  against 4.2.0) is for **in-place** migration behind a Promise facade, and says
  "migrate leaf-first". Its reason, that callers must keep working, does not
  apply to a rewrite beside.
- Kit Langton's effect.solutions recommends the opposite for new code,
  "Service-Driven Development": interfaces first, orchestration that type-checks
  before any leaf exists.
- Run: the R channel names the missing services, a layer declared without its
  dependency composes later, and the old retry policy (linear 2–10 s, 6
  attempts, `Retry-After`) runs on `TestClock` in about 70 ms for a full retry
  sequence.
- Proposal (opinion): a hybrid. Copy the domain and check it alone first, then a
  walking skeleton that already runs offline against saved real pages, then fill
  the leaves one at a time (fetch policy first), each tested on `TestClock`.
  Vertical slices buy little: list, review and book pages share all the
  machinery.

## 1. What the sources say about adopting Effect

### Effect's own (4.2.0 `LLMS.md`, `ai-docs`, clone, effect.website)

- `LLMS.md` (= `node_modules/effect/AGENTS.md`) has one section, "Integrating
  Effect into existing applications". **fetched**:

  > `ManagedRuntime` bridges Effect programs with non-Effect code. Build one
  > runtime from your application Layer, then use it anywhere you need
  > imperative execution, like web handlers, framework hooks, worker queues, or
  > legacy callback APIs.

  Its one example,
  [`04_integration/10_managed-runtime.ts`](https://github.com/Effect-TS/effect/blob/effect%404.2.0/ai-docs/src/04_integration/10_managed-runtime.ts),
  is a Hono app calling `runtime.runPromise(TodoRepo.use(...))` per route.
  Nothing about the order of a migration. **fetched**

- `ai-docs` on services (`01_effect/03_services/index.md`): "Prefer using
  services to encapsulate behaviour over other approaches".
  `20_layer-composition.ts` shows `layerNoDeps` (a layer typed
  `Layer<UserRepository, never, SqlClient>`) and
  `layer = layerNoDeps.pipe(Layer.provide(SqlClientLayer))`.
  `09_testing/20_layer-tests.ts` shows
  `layerTest = layerNoDeps.pipe(Layer.provideMerge(TodoRepo.layerTest))`.
  **fetched**
- The clone: `MIGRATION.md` and `migration/*.md` are v3→v4 only.
  `grep -rli "incremental\|existing codebase\|adopt"` over its Markdown finds
  only the README's pointer to
  "[adoption partners](https://effect.website/adoption-partners)" (paid
  consulting). **fetched**
- effect.website v4 docs: no `llms.txt` (404) and no migration or adoption page
  among the 104 `/docs/v4/…` links in the site navigation. Pages serve a
  Markdown twin at `<page>.md`. **fetched**:
  `curl -sL https://effect.website/docs/v4/getting-started`, links extracted.
  - [runtime.md](https://effect.website/docs/v4/runtime.md): "The
    `ManagedRuntime` simplifies the integration of services and layers with
    other frameworks or tools, particularly in environments where Effect is not
    the primary framework". **fetched**
  - [services.md](https://effect.website/docs/v4/requirements-management/services.md):
    running a program whose R is not `never` is a type error ("Type Error
    Without Service Provision", `@errors: 2345`). **fetched**
  - [layers.md](https://effect.website/docs/v4/requirements-management/layers.md):
    "Service functions should avoid requiring dependencies directly … should
    have the `Requirements` parameter set to `never`"; dependencies belong in
    the layer; names the dependency-free layer `layerWithoutDependencies`.
    **fetched**
- **No guidance** from Effect itself on top-down vs bottom-up vs slices, or on
  rewriting an app beside the old one.

### Effect-TS/skills (official)

- [Effect-TS/skills](https://github.com/Effect-TS/skills): in the `Effect-TS`
  org, MIT, 120 stars, last push 2026-10-09 ("docs: align Effect skills with v4
  GA"). Two skills, nothing else. **fetched**:
  `gh api repos/Effect-TS/skills/git/trees/HEAD?recursive=1`, raw files.
  - `effect-ts` (878 bytes): install `effect`, then add to `AGENTS.md`: "Before
    writing any Effect code, first read `node_modules/effect/AGENTS.md`
    **completely** … search through the source code in
    `node_modules/effect/src`."
  - `effect-v3-to-v4` (8.4 KB, `disable-model-invocation: true`): a
    migrate-and-typecheck loop over `migration/v3-to-v4.md`. v3 only.
- Versus Kit's skill (`scrape-fx/.agents/skills/effect`, 52 KB: `SKILL.md` plus
  9 references): Kit's is an opinionated style guide (services, schedules, HTTP,
  testing with `@effect/vitest`). The official `effect-ts` skill holds no
  guidance itself; it points at the installed `AGENTS.md`, which
  `scrape-fx/AGENTS.md` already does. Neither covers adoption. **fetched**
- Kit's skill on existing code, only: "Established project conventions still
  take precedence" and "Follow the existing codebase's module style when it has
  one". **fetched**: `SKILL.md`, `references/SERVICES_LAYERS.md`.

### effect.solutions (Kit Langton)

- [effect.solutions](https://www.effect.solutions/) states "Effect v4"; its
  `llms.txt` gives
  `Source-Repository: https://github.com/kitlangton/effect-best-practices`,
  which is 404 on GitHub (private or gone). Pages: basics, cli, config,
  data-modeling, error-handling, project-setup, quick-start,
  services-and-layers, testing, tsconfig; no migration page; no `.md` twins
  (404). **fetched**
- [services-and-layers](https://www.effect.solutions/services-and-layers),
  "Service-Driven Development" (top-down). **fetched** (HTML, text extracted):

  > Start by sketching leaf service tags (without implementations). This lets
  > you write real TypeScript for higher-level orchestration services that
  > type-checks even though the leaf services aren't runnable yet.

  > Note: This code won't run yet since Users, Tickets, and Emails lack
  > implementations. But Events orchestration logic is real TypeScript that
  > compiles and lets you model dependencies before writing production layers.

  It then says "When designing with services first, create lightweight test
  implementations."

- The same page has a v3 leftover: "Effect also provides `Effect.Service`". No
  `Service` export in 4.2.0 `Effect.ts` (only `Context.Service`). **fetched**:
  `grep -n "^export .* Service" node_modules/effect/src/Effect.ts` finds none.

### The Effect 4 Handbook (third-party)

- Who: [eugene1g/effect-handbook](https://github.com/eugene1g/effect-handbook),
  a personal account ("Eugene", no bio), sole contributor, 0 stars, MIT, created
  2026-08-12, last push 2026-12-02. Not in the `Effect-TS` org; nothing in it
  claims official status; it lists Effect's docs under "Official upstream
  companions", i.e. as someone else's. **fetched**:
  `gh api repos/eugene1g/effect-handbook`, `…/contributors`,
  `gh api users/eugene1g`,
  [index.md](https://eugene1g.github.io/effect-handbook/index.md).
- Version: "audited 2026-12-02 against Effect 4.2.0 (b16fde22dd9a)", the same
  commit as our clone; editions 4.0 and 4.1 frozen. Examples checked with
  TypeScript 7.0.2 and `@effect/tsgo` 0.74.1. **fetched**:
  [llms.txt](https://eugene1g.github.io/effect-handbook/llms.txt),
  [versions.json](https://eugene1g.github.io/effect-handbook/versions.json).
- [Adopting Effect in an Existing TypeScript Codebase](https://eugene1g.github.io/effect-handbook/deep-dives/adopting-effect-in-an-existing-codebase.md)
  (4,375 words). **fetched**. Its route:

  > audit what the signatures do not say, pin today's behavior, freeze the
  > external contract, migrate leaf-first behind it, keep exactly one seam where
  > Promise meets Effect, make adapters cancellable before adding policy, take
  > the first testing win with `Effect.provideService`, graduate to Layers, then
  > bound the fan-out and decide when you are done.
  - "Migrate leaf-first. Dependencies decide the order. Start where nothing else
    in your code is called, and move up only when the layer below returns
    Effects." Stages: pure values → leaf adapters → typed failures → schemas →
    services and layers → scoped resources, bounded fan-out → shared state.
  - Why leaf-first: "The Promise method stays callable. Add an Effect-returning
    function beside it and make the Promise method delegate."

    > Review: **fetched**. The facade preserves callers. Leaf-first also lets
    > you prove adapter cancellation before deadlines and retries, a dependency
    > this rewrite shares.
    > [Handbook: cancellable adapters](https://eugene1g.github.io/effect-handbook/deep-dives/adopting-effect-in-an-existing-codebase.md#make-adapters-cancellable-before-adding-policy)

  - "Pin current behavior before changing it": characterization tests; "The diff
    of a characterization test is the documented behavior change."
  - "Do not start a wall-clock timer inside the adapter. Let `Effect.timeout`
    own the deadline so `TestClock` can drive it."
  - "Pure, synchronous, dependency-free functions stay plain TypeScript." "No
    service per helper."

- The companion,
  [Anatomy of a Real Effect Application](https://eugene1g.github.io/effect-handbook/deep-dives/anatomy-of-a-real-effect-application.md),
  describes the target, not the path: "Define capabilities before
  implementations", four boundaries (domain, capabilities, implementations,
  edges), a section "A runnable vertical slice". **fetched**

  > Review: **fetched**. The slice makes a full use case runnable with a
  > replaceable memory layer.
  > [Handbook: runnable vertical slice](https://eugene1g.github.io/effect-handbook/deep-dives/anatomy-of-a-real-effect-application.md#a-runnable-vertical-slice)

- Its claim that the official site names the layer `layerWithoutDependencies`
  holds (8 hits in `layers.md`). **fetched**

### Effect Days 2025 workshop (official, v3)

- [Effect-TS/effect-days-2025-workshop](https://github.com/Effect-TS/effect-days-2025-workshop):
  `effect ^3.14.8`, last push 2025-06-13. `slides.md` section two is
  "Incremental Adoption of Effect": wrapping Promise libraries with a service's
  `use` method (shown with `Effect.Service`, v3), callbacks as streams,
  `ManagedRuntime` in Express and React. **fetched**:
  `gh api …/contents/slides.md`.

### Where there is no guidance

- Rewrite beside an untouched old app, with its output as the oracle: none.
- Top-down vs bottom-up vs slices for a rewrite (not in place): none. The two
  explicit positions answer different situations: handbook leaf-first (in place,
  callers must keep working), effect.solutions service-driven (new code).

  > Review: **fetched**. Parallel old/new verification is an established
  > migration pattern. The sources leave an Effect-specific build order for this
  > case **unverified**.
  > [Parallel verification](https://stripe.com/blog/online-migrations)

- Opinion: our constraints (domain copied, nothing imported, no partial use)
  remove the handbook's reason for leaf-first. Its other rules still apply: pin
  behaviour first, adapters cancellable before policy, timers owned by Effect,
  pure code stays plain.

## 2. Mechanisms: what makes each order cheap or costly

Every name below exists in the 4.2.0 source (**fetched**:
`grep -E "^export (const|function|declare const|class) <name>\b"` in
`node_modules/effect/src`; `catch` is exported as `catch_ as catch`). Run
results are from `/tmp/fx-mig-exp` (deleted).

| Mechanism                                                       | Effect on the order                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Context.Service`                                               | An interface with no implementation type-checks. Cheap top-down: the program is written against interfaces. **run**                                                                                                                                                                                                                                                |
| R channel                                                       | `Effect.runPromise(program.pipe(Effect.provide(Pages.layerNoDeps)))` fails: `Type 'Output \| PageSource' is not assignable to type 'never'` (TS2379). The compiler lists what is missing: a checklist for top-down. **run**                                                                                                                                        |
| Layer without its dependencies (`layerNoDeps`)                  | `Pages.layerNoDeps: Layer<Pages, never, PageSource>`, provided later with `Layer.provide(source)`. A leaf can be built before or after its user; neither order is blocked. **run**                                                                                                                                                                                 |
| Test layers (`Layer.succeed`, `Layer.effect`, `provideService`) | A fake `PageSource` in a few lines; `Layer.mergeAll(Pages.layerNoDeps.pipe(Layer.provide(fake)), outputFake)` runs the whole program. Cheap in every order. **run**                                                                                                                                                                                                |
| `Layer.mock`                                                    | `@stability stable`, since 3.17.0: a partial service; missing members "fail with an unimplemented defect when used". Run: `Layer.mock(Output, {})` exits as a failure when `write` runs. Stubs for top-down cost nothing. **fetched**, **run**                                                                                                                     |
| `TestClock`                                                     | Drives `Effect.sleep`, `Effect.timeout*`, `Effect.retry` schedules. Run: a page source that never answers twice, then answers: 15 s timeouts, retried, whole test well under 100 ms. Makes the fetch policy testable per component, in any order. **run**                                                                                                          |
| `Schedule.spaced` + `Schedule.modifyDelay`                      | The schedule's `Metadata` has `attempt` and `input` (the error). `delay = max(2 s × attempt, input.retryAfterMs)` with `times: 5` gives attempts at 0, 2, 6, 12, 20, 30 s (the old app's policy, no jitter); with `Retry-After: 5 s`, 0, 5, 10, 16, 24, 34 s. **run**                                                                                              |
| `Effect.fn`                                                     | Named service methods and spans; no influence on the order. **fetched** (`LLMS.md`: prefer `Effect.fn("name")` for reusable functions)                                                                                                                                                                                                                             |
| `Schema.TaggedError`                                            | Failures typed in E; `Effect.retry({ while })`, `Effect.catchTag(s)`. Defining the failure set early (it is shared by every component) helps every order. **run**                                                                                                                                                                                                  |
| `Effect.forEach(…, { concurrency })`                            | Replaces the old `flow.batch` worker pool: input order kept, first failure interrupts the rest (handbook). The old `Task` type has no reason to exist. **fetched**; interruption on failure **unverified** here (not run)                                                                                                                                          |
| `Effect.tryPromise` / `Effect.promise`                          | Both pass an `AbortSignal` (`promise: (evaluate: (signal: AbortSignal) => PromiseLike<A>)`). Run: interrupting the fiber aborts it. For foreign libraries only: fetch, Playwright, Bun `S3Client`. **fetched**, **run**                                                                                                                                            |
| Wrapping old code with its own timers                           | Run: `Effect.promise` around a Promise with a real 60 s `setTimeout`; `TestClock.adjust("2 minutes")` fires the Effect `timeoutOption` but never the real timer. Old code wrapped as is (`flow.ts`, `realClock`) is not driven by `TestClock`: it would need its own virtual clock again. Wrapping the old machinery is costly; rewriting it is the point. **run** |
| `ManagedRuntime`, `runPromise`                                  | For a non-Effect host calling Effect. `scrape-fx` is all Effect with one edge (`BunRuntime.runMain`), so there is no seam to keep; `runPromise` only in `effectTest`. **fetched**                                                                                                                                                                                  |
| `HttpClient.withRateLimiter`                                    | Retries 429 with no limit unless `times` is set ("Automatic HTTP `429` retries are unlimited unless `times` is specified"). Not a drop-in for the old budget (6 attempts, 100 retries a pass, 10 in a row). **fetched**: `node_modules/effect/src/http/HttpClient.ts` around line 1750 (this closes an open point of `effect-setup.md`)                            |

> Review: **run**. Bounded `Effect.forEach` stops its own siblings. The old
> controller also aborts other active batches and rejects later batches.
> [Effect source](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/Effect.ts)
> · [Legacy flow contract](../../apps/scrape/src/flow/flow.ts)

What a per-request schedule cannot express (**opinion**, from reading
`flow/flow.ts`): the old policy has state shared across requests: a
`Retry-After` holds back every request start, the rate cap spans batches, and
the pass's retry budget (100) and failures-in-a-row (10) fail the pass as
`throttled`. Those need one service with a `Ref` (or `Semaphore`) per pass, not
only `Effect.retry`.

> Review: **run**. With a 1/s cap, a request that already reserved its 1 s slot
> still starts there after a 429 at 10 ms sets a 30 s hold. Test that race and
> decide explicitly whether to preserve it.
> [Old admission logic](../../apps/scrape/src/flow/flow.ts)

## 3. Proposal for this repo (for discussion)

### The old app, as services

From reading `apps/scrape/src` (line counts with tests excluded, **fetched**:
`wc -l`):

| Old                                                                                                                                                     | Role                                                                             | In `scrape-fx` (opinion)                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `goodreads.ts` 446, `list/parse.ts` 352, `review/parse.ts` 119, `review/timeline.ts` 132, `book/parse.ts` 129, `login/classify.ts` 69                   | schema (zod), parsers (cheerio), page classifier                                 | copied, plain TS; one `Effect.try` where a parser is called                                                                  |
| `checkCompleteness` (`list/scrape.ts`), `withProgress` (`review/scrape.ts`), `withBookFields` (`book/scrape.ts`), warnings in `run.ts`, `report.ts` 190 | pure checks and merges, mixed into the "scrape" files                            | copied, plain TS                                                                                                             |
| `failure.ts` 159                                                                                                                                        | `Step` × `FailureMode`, `restarts()`                                             | `Schema.TaggedError`s; "restarted" becomes a union type                                                                      |
| `fetchListPages`, `fetchReviewPages`, `fetchBookPages` (the rest of the three `*/scrape.ts`)                                                            | build `Task`s, call `flow.batch`                                                 | `Effect.forEach(…, { concurrency })` over `Pages.get`, inside the program                                                    |
| `flow/flow.ts` 351, `flow/clock.ts` 26, `flow/settings.ts` 72, `flow/virtual-clock.ts` 76, `limits.ts` 86                                               | concurrency, rate cap, retries, budget, Retry-After, events                      | `Pages` (fetch policy): `Effect.timeout`, `Schedule`, a per-pass `Ref`; `TestClock` replaces the virtual clock               |
| `pages/source.ts` 176                                                                                                                                   | signed-in fetch, timeout, status → failure                                       | `PageSource` live layer: `fetch` via `tryPromise` (or `effect/http`), plus the copied `acceptPage`                           |
| `pages/cache.ts` 87                                                                                                                                     | save pages, read-through on restart                                              | a `PageSource` decorator layer over `FileSystem`; the same code reads a saved-pages directory offline                        |
| `restart.ts` 42, `run.ts` 202, `scrape.ts` 286                                                                                                          | passes, restarts after 60 s (≤ 100), deadline, wiring                            | the program: `pass` with `Effect.timeout(120 min)`, `Effect.retry` on restartable failures; `main` with `BunRuntime.runMain` |
| `outputs.ts` 123, `upload.ts` 56, `logs.ts` 120, `progress.ts` 54, `cli.ts` 75, `cron.ts` 204, `login/login.ts` 183 (`savedSession`)                    | files and CUE, S3, run log, stdout progress, flags, schedule, Playwright session | `Outputs`, `Upload`, `Session` services (foreign calls via `tryPromise`); `Logger`; `effect/cli`; `Schedule.cron`            |
| `testing/fake-goodreads.ts` 485, `run.test.ts` (84 full runs)                                                                                           | fake Goodreads over `fetch`                                                      | a fake `PageSource` from `fixtures/`; per-component tests                                                                    |

### Steps

Each step ends with `bun run ci` in `scrape-fx/` passing.

0. **The oracle** (needs the user: it contacts Goodreads). One run of the old
   app with `--save-pages`; keep its `data/scrape/pages/` and the
   `goodreads.json` of the same run together under `scrape-fx/data/`
   (gitignored). Checked against: nothing; it is the reference. Copy
   `apps/scrape/fixtures/` (scrubbed) for committed tests.
1. **Domain, no Effect.** Copy the schema, parsers, classifier, checks, merges
   and warnings. A script composes them over the saved pages: parse list pages,
   completeness, review pages, shelf check, book pages, merge, serialize.
   Checked against: the oracle's `goodreads.json`, byte for byte, and CUE. This
   settles "same output" before any machinery exists.

   > Review: **fetched**. That checks one capture through the replay driver.
   > Compare the bytes emitted by the app's actual writer as well.
   > [Legacy writer](../../apps/scrape/src/outputs.ts)

2. **Walking skeleton.** Failures as tagged errors; `Context.Service` interfaces
   (`Session`, `PageSource`, `Pages`, `Outputs`, `Upload`); `pass` and `run` as
   `Effect.gen`; `main`. Live layers absent (R lists them); test layers: a
   saved-pages `PageSource`, `Pages` as plain pass-through, an in-memory
   `Outputs`. Checked against: step 1's output, now through the program; the R
   channel shows what is left.
3. **Fetch policy (`Pages`).** Timeout per page type, linear backoff with
   jitter, `Retry-After` (also holding back other starts), 6 attempts, pass
   budget, failures in a row, concurrency, rate cap. Checked against: the old
   `flow.test.ts` cases (27) and the "fail-closed, through the page source"
   cases of `run.test.ts` (9), restated as component tests on `TestClock` with a
   scripted fake `PageSource`.
4. **Restarts and the deadline.** Retry the pass on restartable failures, 60 s
   apart, at most 100; 120 min deadline; restarts read saved pages (the cache
   decorator). Checked against: `scrape.test.ts` "restarts" (5) and
   `run.test.ts` restart and deadline cases, on `TestClock`.
5. **Live leaves.** `PageSource` over `fetch` (signal passed, no own timer),
   `Session` over the copied Playwright code, `Outputs` (atomic write, `cue vet`
   via `effect/process`), `Upload` (Bun `S3Client`), logs, progress, CLI, cron.
   Checked against: small fakes of each foreign call; `cron` on `TestClock` as
   in the existing `hello` test.

   > Review: **run**. Cancellation must cover the fetch body as well as headers.
   > Serial `Effect.schedule` omits a busy tick and emits no skip event. The
   > current cron test covers idle ticks.
   > [Current fetch seam](../../scrape-fx/src/page-source.ts) ·
   > [Existing cron test](../../scrape-fx/src/hello.test.ts)

6. **Side by side** in Docker, per the criteria.

### Trade-offs of the alternatives (opinion)

- **Pure bottom-up** (failures, page source, fetch policy, pages, then the
  program). Each leaf tested early, but its interface is designed before the
  program that uses it exists; the same-output check comes last, after all the
  machinery. Matches the handbook, whose reason (callers in production) we do
  not have.
- **Pure top-down** with stubs. The R channel is a free checklist and
  `Layer.mock` makes stubs free; but with only stubs nothing runs. Here that
  cost is small: a saved-pages `PageSource` is a real leaf that is cheap to
  write, which is why the proposal is top-down from step 2.
- **Vertical slices** (list, then review, then book). The three page types share
  one fetch policy, one page source, one cache; slice 1 would build all of it,
  and slices 2 and 3 would add only domain code. `goodreads.json` needs all
  three page types, so the full check waits for slice 3 (a partial one, list
  fields only via `jq`, is possible). The checks also cross slices (the shelf
  check joins list and review).

  > Review: **fetched**. The in-progress list slice already exercises a fake
  > transport without the shared cache or full policy.
  > [List slice tests](../../scrape-fx/src/list-pages.test.ts)

- **Wrap copies of old code** (`tryPromise` around `flow.ts` or `runScrape`).
  Fastest to a running app, but it keeps the old machinery (against "less
  machinery") and its own timers, which `TestClock` cannot drive (run). Only for
  foreign libraries.

## ChatGPT's leads, checked

- **Effect 4 Handbook exists, with the adoption guide, `.md` twin and
  `llms.txt`**: confirmed (all 200). **fetched**
- **"Audited against Effect 4 RC 116"** for the adoption guide: wrong for what
  is served now. Its header says "effect@4.2.0, audited 2026-12-02". **fetched**
- **"Latest edition is Effect 4.2, audited 2026-12-02 against 4.2.0; some
  chapters against earlier 4.x"**: first half confirmed. Second half not found:
  the index says "All chapters and deep dives inherit this edition's audit
  target". **fetched**
- **The guide walks through incremental conversion preserving the Promise
  interface, typed errors, services, DI, cancellation, testing**: confirmed.
  **fetched**
- **"The Effect 4 Handbook is the strongest comprehensive resource"**:
  unverifiable as stated. It is third-party and single-author (not said by
  ChatGPT), and does not address a rewrite beside. **fetched** (authorship)
- **Handbook deep-dive links** (anatomy, failure-retry, bounded worker,
  streaming, durability, choosing primitives, review checklists, concurrency
  coordination, workflows, scheduling-time): confirmed, 200. **Owning
  Lifetimes** link wrong: 404; the page is
  `deep-dives/owning-lifetimes-startup-readiness-and-shutdown.md`. **fetched**
- **Effect Days workshop, official, predates Effect 4, has an incremental
  adoption section**: confirmed (`Effect-TS` org, `effect ^3.14.8`, slides
  "Incremental Adoption of Effect"). **fetched**
- **effect.website/docs/v4/onboarding** and
  **effect.website/docs/v4/scheduling/cookbook**: confirmed, 200. "The
  authoritative API reference": partly; it has narrative guides, not a migration
  page. **fetched**
- **"Official Effect skills" at Effect-TS/skills**: confirmed official (the
  `Effect-TS` org). What it has: a pointer to the installed `AGENTS.md`, and a
  v3→v4 migration skill. Nothing on adoption. **fetched**
- **effect-analyzer**: exists; npm `effect-analyzer` 4.4.3, peer
  `effect ^4.0.7`, modified 2026-12-03, repo pushed 2026-12-03, 32 stars. Its
  migration mode is "heuristic pattern matching, not type analysis" (try/catch,
  `Promise.all`, `setTimeout`, `fetch`, class DI → Effect equivalents). Not run.
  **fetched**
- **effect-migrate**: exists, but on **v3** (`@effect-migrate/core` 0.5.0
  depends on `effect 3.19.2`, `@effect/platform 0.93.0`), last push 2025-11-09,
  7 stars, "for adopting Effect with Amp coding agents". Not for v4. **fetched**
- **Section 3's substitution table** (async → `Effect.gen`, `p-limit` →
  `Semaphore`, `p-retry` → `Effect.retry` + `Schedule`, …): the names exist in
  4.2.0 except those not checked (`PersistedQueue`, `Workflow`, `Pool`,
  `SynchronizedRef`); they are not needed here. Generic, written for "a
  conventional asynchronous TypeScript application". **fetched** for the names
  checked in section 2
- **"Migrate one complete scraping pipeline before the central coordinator"**:
  unverifiable advice, not from a source; it is the vertical-slice option,
  discussed above.

## Open points

- The oracle needs one real run of the old app with `--save-pages`: the user's
  call (it contacts Goodreads). The pages and `goodreads.json` must come from
  the same run.
- Parsers stay on zod and keep throwing (wrapped once with `Effect.try`), or
  move to `Schema` and return typed failures: a choice that changes how much
  domain code is copied unchanged.
- Old log lines and `report.ts` text: kept identical or not? Not a criterion
  today; only `goodreads.json` is.
- The shared fetch-policy state (rate cap across batches, `Retry-After` holding
  every start, pass budget) as one service with a `Ref`: designed in this
  research, not built. **unverified**
- `Effect.forEach` with `concurrency` interrupting siblings on the first
  failure: from the handbook, not run here. **unverified**
- `effect/http` `HttpClient` vs plain `fetch` in `tryPromise` for the live page
  source: not compared; `HttpClient` is `@stability unstable`
  (`effect-setup.md`).
- How `Schedule.cron` handles a fire time during a run (open in
  `effect-setup.md`) is still open.

  > Review: **run**. A three-hour tick started at 00:04 and 04:04, omitting
  > 02:04.
  > [Schedule implementation](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/Schedule.ts)

## Review (Codex gpt-6.2-sol, 2026-12-04)

### Errors found

- **fetched**. The absence claim is too broad. Stripe ran both subscription read
  paths in production, flagged unequal results, and switched after they matched.
  Scientist defaults to equality, allows a stricter comparator, and documents
  false mismatches when data changes between reads. An Effect-specific precedent
  for two standalone jobs and byte-identical files is **unverified**.
  [Stripe](https://stripe.com/blog/online-migrations) ·
  [Scientist](https://raw.githubusercontent.com/github/scientist/main/README.md)
- **fetched**. Adoption uses the facade to keep existing callers working and
  explicitly puts adapter cancellation before retry and timeout. Anatomy shows
  an executable use case backed by memory. The current list tests show shared
  request policy can follow a slice.
  [Adoption](https://eugene1g.github.io/effect-handbook/deep-dives/adopting-effect-in-an-existing-codebase.md)
  ·
  [Anatomy](https://eugene1g.github.io/effect-handbook/deep-dives/anatomy-of-a-real-effect-application.md)
  · [List tests](../../scrape-fx/src/list-pages.test.ts)
- **run**. The old `Retry-After` gate misses starts already waiting on a
  reserved slot. **fetched**. Cache hits bypass rate admission. Bounded
  `Effect.forEach` scopes failure to one batch. The old `Flow` also aborts
  concurrent batches and rejects later ones.
  [Flow](../../apps/scrape/src/flow/flow.ts) ·
  [Cache](../../apps/scrape/src/pages/cache.ts)
- **run**. With a stalled fake body, the current split-thunk pattern timed out
  with the transport signal still live. A single thunk through body consumption
  aborted it. Serial cron scheduling skips a busy tick silently, while the
  legacy cron reports it. [Fetch seam](../../scrape-fx/src/page-source.ts) ·
  [Effect source](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/Effect.ts)
  · [Legacy cron](../../apps/scrape/src/cron.ts)

### Confirmed

- **fetched**. Handbook edition 4.2 audits `4.2.0` at `b16fde22dd9a`, matching
  the clone. Upstream shows the runtime bridge and layer wiring. Kit sketches
  tags first and still mentions the removed `Effect.Service`. The official
  skills and v3 workshop lack ordering guidance for this specific rewrite.
  [Edition](https://eugene1g.github.io/effect-handbook/llms.txt) ·
  [Upstream](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/LLMS.md)
  ·
  [Layer guide](https://effect.website/docs/v4/requirements-management/layers.md)
  · [Kit](https://www.effect.solutions/services-and-layers) ·
  [Skills](https://raw.githubusercontent.com/Effect-TS/skills/HEAD/README.md) ·
  [Workshop](https://raw.githubusercontent.com/Effect-TS/effect-days-2025-workshop/HEAD/slides.md)
- **fetched**, **run**. API names resolve against the pin. This includes root
  `Pool` and `SynchronizedRef`, `PersistedQueue` from `effect/persistence`, and
  `Workflow` from `effect/workflow`. Both six-attempt timelines reproduced.
  Bounded `forEach` kept input order and interrupted its in-flight sibling on
  failure. `withRateLimiter`'s 429 retry ceiling is optional and its scope
  differs from the pass budget.
  [Effect](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/Effect.ts)
  ·
  [Schedule](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/Schedule.ts)
  ·
  [HTTP client](https://raw.githubusercontent.com/Effect-TS/effect/effect%404.2.0/packages/effect/src/http/HttpClient.ts)

### Missing options

- **fetched** for the seam, **unverified** as a build plan. Use the old test's
  fake transport and temporary-output seam to generate a small, scrubbed full
  golden file before the live capture. Run the new full path over the same
  responses, compare serialized bytes with `cmp`, and run CUE. Cheap and
  repeatable, with less coverage of real markup. Keep the captured old pages and
  matching JSON for the later replay.
  [Old test harness](../../apps/scrape/src/run.test.ts) ·
  [Legacy writer](../../apps/scrape/src/outputs.ts)
- **unverified** design. Extend the existing list slice through one fake
  list/review/book chain. Give a batch its source as a function or via
  `Effect.provideService` first. Add layers where construction, substitution or
  lifetime needs them. This tests joins and serialization early at the cost of a
  fixture spanning all three stages.
  [Current slice](../../scrape-fx/src/list-pages.ts) ·
  [Handbook: first test seam](https://eugene1g.github.io/effect-handbook/deep-dives/adopting-effect-in-an-existing-codebase.md#take-the-first-testing-win-with-effectprovideservice)
- **fetched** for limits and permissions, **unverified** for rollout. In the
  Docker trial, retain the exact object pair and run timestamps. A one-hour
  stagger can still overlap a two-hour pass, and inputs can change between runs.
  Triage a mismatch with same-input replay. The checked-in writer policy grants
  only `goodreads.json`. The shadow key needs a write grant and an authorized
  reader. [Limits](../../apps/scrape/src/limits.ts) ·
  [Writer policy](../../infra/s3/app-policy.json) ·
  [Reader policy](../../infra/s3/bucket-policy.json)

### Verdict on the proposed order

- **unverified**, proposed order. Keep the hybrid and combine steps 1–2 into one
  runnable offline path with the actual serializer. Develop the thin cancellable
  transport alongside it before wiring retry and timeout. Test the stalled body
  and reserved-slot race early. Keep the cache per run, retry state per pass,
  and the pass deadline inside the restart loop. Add CUE/rename and
  publish-on-success checks before Docker. Measure request machinery on both
  sides with the same split, including cache admission and restart plumbing.
  [Legacy pass](../../apps/scrape/src/scrape.ts) ·
  [Criteria](../effect-rewrite-criteria.md) ·
  [Handbook: one policy owner](https://eugene1g.github.io/effect-handbook/deep-dives/anatomy-of-a-real-effect-application.md#one-owner-per-policy)
