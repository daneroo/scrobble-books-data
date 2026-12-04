# Effect v4 setup for `scrape-fx`

Research, 2026-12-04. Every claim is marked **fetched** (with the source or the
command run) or **unverified**. "Run" means tried in a `/tmp` scratch dir (`bun`
1.4.5, `typescript` 6.0.3), never in this repo. Source of truth: the
`effect@4.2.0` tag, shallow-cloned to `~/.cache/effect-4.2.0`, and the published
npm tarballs.

## What was set up

Revised 2026-12-04, after the research: `scrape-fx/` is an independent project
at the repo root, not a workspace app `apps/scrape-fx`. Sections 3 and 4 below
were written for the workspace app on TypeScript 6; where they differ, this
section wins. The files themselves are the source of truth:
`scrape-fx/package.json`, `tsconfig.json`, `.oxlintrc.json`, `dprint.json`.

- Independence: `bun install` in a directory the root `workspaces` glob does not
  match writes its own `bun.lock` and `node_modules/` there and leaves the root
  alone. **fetched** (run in `/tmp`, bun 1.4.5).
- The root tools ignore `scrape-fx/`: `tsconfig.json` `exclude`, ESLint
  `ignores`, `.prettierignore`, markdownlint `ignores`, and root `bun test` runs
  `./apps` only. Its `ci` runs in its own workflow, `unit-fx.yml`, on pushes
  that touch `scrape-fx/`.
- Domain code from `apps/scrape` is copied in, not imported, so
  `exactOptionalPropertyTypes` is on (the `failure.ts` conflict in section 4 no
  longer applies).
- Tooling follows Effect's own:
  - TypeScript 7.0.2 with `@effect/tsgo` 0.74.4, which supports TypeScript
    `7.0.2`, oxlint `1.93.0`–`1.96.0` and oxlint-tsgolint `7.0.2006`,
    `7.0.2009`. **fetched**: the package README, "Supported Package Versions".
  - Lint: oxlint 1.96.0 + oxlint-tsgolint 7.0.2009, type-aware, extending
    `@effect/tsgo`'s `recommended` preset, with the language-service
    `diagnostics: false` so Effect diagnostics come from oxlint only.
    **fetched**:
    [Oxlint setup guide](https://github.com/Effect-TS/tsgo/blob/main/docs/README.md).
    Run as `effect-tsgo oxlint`, which patches nothing in `node_modules`
    (**fetched**: package README, "Run the patched tools without patching").
    Native rules copied from Effect's
    [base config](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/tools/oxc/oxlintrc.json),
    minus its `effect/*` rules: `@effect/oxc` is private, `npm view` gives 404.
    **fetched**.
  - Format: dprint 0.66.1 with Effect's
    [dprint.json](https://github.com/Effect-TS/effect/blob/effect%404.2.0/dprint.json)
    (Effect's repo: `"lint": "oxlint -f unix && dprint check"`). **fetched**.
  - Check: `effect-tsgo tsc -p tsconfig.json`. Effect's repo checks with
    `effect-tsgo tsrs -b` (tsrs is a 7.1 beta) and keeps `tsc -b` as
    `check-tsc`. **fetched**: tag `package.json`.
- Checked by planting errors (**fetched**, run): a floating `Effect.log` fails
  the lint with `effecttsgo(floating-effect)`; `var`, `console.log` and
  `.map().flat()` fail it too. `BunRuntime.runMain` is reported as
  `unstable-api-usage`, a warning that does not fail the lint.
- Skill: installed from `scrape-fx/` with the command in section 2; it wrote
  `scrape-fx/.agents/skills/effect/`, the `scrape-fx/.claude/skills/effect`
  symlink and `scrape-fx/skills-lock.json` (version 2). The root
  `skills-lock.json` is unchanged.
- Tests: `bun:test` plus `effectTest` (`scrape-fx/src/effect-test.ts`, on
  `TestClock`, without TestConsole, which is unstable). The cron test fires at
  00:04, 02:04, 04:04 over 6 h of test clock; both tests run in about 100 ms.

## 1. Packages, versions, module paths

### Packages

- `effect` 4.2.0 (published 2026-12-02): no `dependencies`, no peers, unpacked
  78 MB (it ships `src/`, `dist/`, maps and `ai-docs/`). **fetched**:
  `npm view effect@4.2.0 dependencies peerDependencies dist.unpackedSize`, then
  install in `/tmp`.
- `@effect/platform-bun` 4.2.0: peer `effect ^4.2.0`; dependency
  `@effect/platform-node-shared` 4.2.0 (exact). That one pulls in `ws` and
  `@types/ws`. **fetched**: `npm view @effect/platform-bun@4.2.0`,
  `npm view @effect/platform-node-shared@4.2.0`.
- Don't list `@effect/platform-node-shared` yourself; it comes with
  `platform-bun`. **fetched**: a `/tmp` workspace install showed it under the
  app.
- Not for v4: `@effect/platform` 0.97.2 and `@effect/cli` 0.77.2 both peer on
  `effect ^3.22.2`. Their code now ships inside `effect`. **fetched**:
  `npm view @effect/platform peerDependencies`, `npm view @effect/cli`, and
  [MIGRATION.md "Package Consolidation"](https://github.com/Effect-TS/effect/blob/effect%404.2.0/MIGRATION.md).
- Requirements: TypeScript 5.9 or later, and `"strict": true`. Effect 4.x is
  LTS. **fetched**:
  [packages/effect/README.md](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/README.md).
- Dependency isolation under Bun's isolated linker (this repo uses it:
  `node_modules/.bun/`) holds. In a `/tmp` copy of the workspace layout,
  `apps/scrape` could not `import("effect")`. `apps/scrape-fx` could import a
  file from `apps/scrape/src` that uses `zod`, which resolved from
  `apps/scrape/node_modules`. **fetched** (run).

### Module paths in 4.2.0

There is no `effect/unstable/*` any more. Release 4.0.0-rc.118 moved those
modules to `effect/*` and left no compatibility paths. Both the grouped barrel
(`effect/http`) and the direct path (`effect/http/HttpClient`) resolve
(`exports`: `"./*": "./dist/*.js"`). **fetched**:
[CHANGELOG](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/CHANGELOG.md)
(PR #8354, under `4.0.0-rc.118`), and `node_modules/effect/package.json`.

Each module's top-level `@stability` tag, read from the 4.2.0 `src/*.ts`
(**fetched**):

| Need                  | Import                                                               | Module stability |
| --------------------- | -------------------------------------------------------------------- | ---------------- |
| HTTP client           | `effect/http` (`HttpClient`, `HttpClientRequest`, `FetchHttpClient`) | unstable         |
| Bun HTTP layer        | `@effect/platform-bun` `BunHttpClient`                               | unstable         |
| Child process         | `effect/process` (`ChildProcess`, `ChildProcessSpawner`)             | unstable         |
| Bun platform services | `@effect/platform-bun` `BunServices.layer`                           | unstable         |
| Schedule              | `effect` `Schedule`                                                  | stable           |
| Cron                  | `effect` `Cron`, `Schedule.cron`                                     | stable           |
| Clock                 | `effect` `Clock`                                                     | stable           |
| TestClock             | `effect/testing` `TestClock`                                         | stable           |
| TestConsole           | `effect/testing` `TestConsole`                                       | unstable         |
| Schema                | `effect` `Schema`                                                    | stable           |
| Config                | `effect` `Config`, `ConfigProvider`                                  | stable           |
| Logger                | `effect` `Logger`, `References.MinimumLogLevel`                      | stable           |
| CLI                   | `effect/cli` (`Command`, `Flag`, `Argument`)                         | unstable         |
| Rate limiter          | `effect/persistence` `RateLimiter`                                   | unstable         |
| Semaphore             | `effect` `Semaphore`                                                 | stable           |
| FileSystem, Path      | `effect` `FileSystem`, `Path`                                        | unstable         |
| Runtime               | `effect` `Runtime`                                                   | stable           |
| Services              | `effect` `Context` (`Context.Service`)                               | stable           |

Per-export tags that differ from their module's tag (**fetched**,
`/tmp/fx-scratch/tools/stab.py` over `src/`):

- unstable: `Logger.toFile`, `HttpClient.retryTransient`,
  `HttpClient.withRateLimiter`, `RateLimiter.layer`,
  `RateLimiter.layerStoreMemory`, `ChildProcess.make`, `Command.run`,
  `FetchHttpClient.layer`.
- stable: `Schedule.cron`, `Schedule.spaced`, `Schedule.exponential`,
  `Effect.schedule`, `Effect.repeat`, `Effect.retry`, `Effect.timeout`,
  `Effect.fn`, `TestClock.adjust`, `TestClock.setTime`, `TestClock.layer`,
  `Config.String`, `Config.Redacted`, `ConfigProvider.fromEnv`,
  `Schema.TaggedError`, `Schema.decodeUnknownEffect`, `Semaphore.make`,
  `Runtime.makeRunMain`.
- What "unstable" means: new features in patch releases, breaking changes in
  minor releases. "experimental": breaking changes in patch releases. Pinning
  exact versions covers both. **fetched**: MIGRATION.md "Unstable Module
  System".

API notes from running code against 4.2.0 (**fetched**, run):

- Constructors are capitalised: `Flag.Boolean`, `Config.String`. `Flag.boolean`
  and `Config.string` are `undefined`.
- `BunServices.layer` provides
  `ChildProcessSpawner | FileSystem | Path | Terminal | Stdio`.
  `BunChildProcessSpawner` re-exports node-shared's `NodeChildProcessSpawner`.
  `BunHttpClient` re-exports `FetchHttpClient`, plus `layerOptions` for Bun
  `fetch` init. **fetched**:
  [BunServices.ts](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/platform/bun/src/BunServices.ts).
- `RateLimiter` needs a `RateLimiterStore` (`layerStoreMemory` or Redis).
  `HttpClient.withRateLimiter` retries `429` responses with no limit unless you
  set `times`. **fetched** for the exports; the 429 behaviour is **unverified**
  (taken from Kit's `HTTP_CLIENTS.md`, not checked in the source).
- A CLI with `Command.make` + `Flag.Boolean` + `Command.run({ version })` +
  `Effect.provide(BunServices.layer)` + `BunRuntime.runMain` parses `--publish`
  and prints `--help`. **fetched** (run).

## 2. Kit Langton's effect skill

Source: <https://github.com/kitlangton/skills/tree/main/skills/effect>.
**fetched** with `gh api repos/kitlangton/skills/contents/skills/effect/...`.

- Files (52,141 bytes in total): `SKILL.md` (7,441) and `references/`:
  `CACHING`, `CONFIG`, `HTTP_CLIENTS`, `SCHEDULING`, `SCHEMA`,
  `SERVICES_LAYERS`, `STREAMS`, `TESTING`, `V4_APIS` (`.md`, 3–6 KB each).
- Target: "Reviewed against Effect **4.0.0**, upstream commit `6389d9ac6`". That
  commit is `effect@4.0.0` + 20 commits (2026-10-02). **fetched**:
  `gh api repos/Effect-TS/effect/compare/effect@4.0.0...6389d9ac6…`.
- Last change to the skill: `a153792196`, 2026-10-02, "update skill for current
  v4 APIs". The `main` commit the CLI recorded at install was `71195e36024e`.
  **fetched**.
- v3 leftovers against 4.2.0: none found. Every one of the 203 `Module.member`
  references in the skill exists in 4.2.0, except type-only names and the v3
  names in `V4_APIS.md`'s "old → new" table. Its `ts` blocks show no
  missing-export or wrong-arity errors. It already uses `effect/http`,
  `effect/testing`, `Context.Service`, `Effect.catch`, `Config.String` and
  `Schema.TaggedError`. **fetched**: `/tmp/fx-scratch/tools/check.ts` and `tsc`
  over the extracted blocks.
- Mismatches with this repo:
  - `TESTING.md` assumes `@effect/vitest`, which does not run under `bun test`
    (see [testing](#5-testing-with-bun-test)).
  - Examples import relative files as `./x.js`; this repo writes `./x.ts`.
  - It says "do not introduce `Schema.Class`" as a default. Effect's own
    `LLMS.md` schema basics use `Schema.Class`. A style choice, not an error.
    **fetched**.
- Install, tested in `/tmp`:
  `npx skills@1.10.1 add https://github.com/kitlangton/skills/tree/main/skills/effect -a universal -a claude-code -y`,
  run from `apps/scrape-fx/`. **fetched** (run). It wrote:
  - `apps/scrape-fx/.agents/skills/effect/` (72 KB)
  - `apps/scrape-fx/.claude/skills/effect` → a symlink to
    `../../.agents/skills/effect`, the same layout as the repo root
  - `apps/scrape-fx/skills-lock.json`
- Using only `-a claude-code` copies the files into `.claude/skills/` and
  creates no `.agents/`. **fetched** (run).
- The CLI's "project" is the current directory (`process.cwd()` in
  `dist/cli.mjs`). So the root `skills-lock.json` stays untouched. **fetched**.
- Lock version: `skills` 1.10.1 writes lock **version 2**. It upgrades a version
  1 lock (the root one is v1) whenever it reads one. Don't run it at the root
  unless that upgrade is wanted. **fetched**: `npm pack skills@1.10.1`, README
  "Lock File Content Hash".
- To pin a commit, the docs show `owner/repo@<sha> --skill <name>`. **fetched**
  from the docs; **unverified** (not run).
- Telemetry: `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` turns off both telemetry
  and the skills.sh audit requests. **fetched**: README "Telemetry".
- Scope: Claude Code loads `<subdir>/.claude/skills/` skills "once Claude works
  on files there". A session started at the root sees them as
  `apps/scrape-fx:effect`. **fetched**:
  [Claude Code skills docs](https://code.claude.com/docs/en/skills). Nested
  `CLAUDE.md` files also load on demand. **fetched**:
  [memory docs](https://code.claude.com/docs/en/memory).
- Repo linters on a nested vendored skill (**fetched**, run in a `/tmp` copy
  with the repo's config files):
  - `.prettierignore`'s `.agents/` pattern matches at any depth, so
    `prettier --check .` ignores the skill.
  - markdownlint's `ignores` (`.agents/**`) only match at the root, so it lints
    the 20 nested files: 0 issues today.
  - Adding `**/.agents/**` and `**/.claude/skills/**` keeps upstream changes
    from breaking `ci`.
- Bonus: `node_modules/effect/AGENTS.md` and `CLAUDE.md` (22 KB each, both
  byte-identical to the tag's `LLMS.md`) plus `node_modules/effect/ai-docs/`
  come with every install and always match the installed version. A nested
  `apps/scrape-fx/AGENTS.md` can point agents at them. **fetched**:
  `cmp ~/.cache/effect-4.2.0/LLMS.md node_modules/effect/AGENTS.md`.

## 3. Effect Language Service

Written for TypeScript 6; `scrape-fx` is on TypeScript 7 with `@effect/tsgo`
(see [What was set up](#what-was-set-up)).

- `@effect/language-service` 0.87.5 (2026-10-16): no dependencies, no peers; bin
  `effect-language-service`. **fetched**: `npm view`.
- TypeScript 6.0.3: supported. The CLI throws `TypeScriptFoundIsNot5Or6` outside
  "5.x and 6.x" and sends TS 7 users to
  [`@effect/tsgo`](https://github.com/Effect-TS/tsgo) (0.74.4). **fetched**: the
  string in `cli.js`;
  [0.86.5 release](https://github.com/Effect-TS/language-service/releases/tag/%40effect%2Flanguage-service%400.86.5).
  npm `typescript` `latest` is now 7.0.2. **fetched**:
  `npm view typescript dist-tags`.
- Effect v4 support: 0.87.5 notes say "Update Effect v4 support to 4.0.5".
  Nothing newer is named. It did run cleanly against 4.2.0 code in `/tmp`.
  **fetched**:
  [0.87.5 release](https://github.com/Effect-TS/language-service/releases/tag/%40effect%2Flanguage-service%400.87.5).
- tsconfig: `"plugins": [{ "name": "@effect/language-service" }]`. Options
  include `diagnosticSeverity`, `ignoreEffectWarningsInTscExitCode` (default
  false) and `includeSuggestionsInTsc`. **fetched**: package `README.md`
  "Options".
- Plain `tsc` ignores `plugins`. Two ways to get Effect diagnostics in CI, both
  run in `/tmp`:
  1. **`effect-language-service diagnostics --project <tsconfig>`**
     (recommended). No patching. A `floatingEffect` error gives exit 1; a clean
     run with only a `message` gives exit 0. `--strict` makes warnings fail.
     `--format github-actions` exists. **fetched** (run, plus `--help`).
  2. **`effect-language-service patch`** rewrites
     `node_modules/typescript/lib/{typescript,_tsc}.js`. Patched
     `tsc -p apps/scrape-fx` then failed with `TS3 … effect(floatingEffect)`,
     exit 2. Root `tsc` (no plugin) still passed. It has to run from the dir
     that holds `node_modules/typescript` (the repo root) and be re-applied
     after every install (`prepare`). **fetched** (run).
- Why not patch: it mutates a shared package. On macOS the Bun cache copy stayed
  clean (different inode, link count 1). On Linux, if `bun` installs by
  hardlink, patching could reach the global cache: **unverified**.
  `bun install --help` on macOS shows `clonefile` as the default backend; the
  Linux default was not checked.
- Scoping: diagnostics run only where a tsconfig lists the plugin, so
  `apps/scrape` (root tsconfig, no plugin) is never checked. With the plugin
  installed only in `apps/scrape-fx` (isolated linker), both the CLI and a patch
  run from the root resolved it. **fetched** (run).
- Not in 0.87.5: `unstableApiUsage`, `experimentalApiUsage`, `apiStabilityLeak`.
  These rules are in Effect's `tsconfig.base.json` but exist only in
  `@effect/tsgo` (TS 7). **fetched**: absent from `schema.json`;
  `gh api search/code?q=unstableApiUsage+repo:Effect-TS/tsgo` found 49 hits, the
  same search in language-service found 0.
- ESLint: no v4 Effect plugin. `@effect/eslint-plugin` 0.3.2 was last published
  2025-04-24. Effect's own repo lints with `oxlint` + `dprint`. The existing
  root ESLint config covers `apps/scrape-fx` unchanged. **fetched**:
  `npm view @effect/eslint-plugin time`, tag `package.json` scripts. Whether
  `tseslint` recommended flags common Effect code: **unverified**.

## 4. tsconfig and the root `tsc`

Written for a workspace app; `scrape-fx` is independent and the root `tsc`
excludes it (see [What was set up](#what-was-set-up)).

Effect's own base config, at the tag
([tsconfig.base.json](https://github.com/Effect-TS/effect/blob/effect%404.2.0/tsconfig.base.json)),
**fetched**:

- Strictness: `strict`, `exactOptionalPropertyTypes`, `noUnusedLocals`,
  `noUnusedParameters`, `noImplicitOverride`, `noFallthroughCasesInSwitch`,
  `noErrorTruncation`, `skipLibCheck`.
- Modules: `module: NodeNext`, `moduleDetection: force`, `verbatimModuleSyntax`,
  `rewriteRelativeImportExtensions`, `erasableSyntaxOnly`.
- Build: `composite` and `incremental` (it builds with `tsc -b`).
- Plugin: `effectFn: ["untraced"]`,
  `namespaceImportPackages: ["effect", "@effect/*"]`,
  `effectFnOpportunity: error`.

What the package README actually requires is only `strict`. **fetched**.

The root config already has `strict`, `noImplicitOverride`,
`noFallthroughCasesInSwitch`, `noUncheckedIndexedAccess`,
`verbatimModuleSyntax`, `moduleDetection: force`, `skipLibCheck`, and
`module: Preserve` + `bundler` resolution, which suits Bun. A scratch app
extending it type-checked `runMain`, `Context.Service`, layers, `TestClock` and
the CLI with 0 errors, with `exactOptionalPropertyTypes` both on and off.
**fetched** (run).

**`exactOptionalPropertyTypes` conflict**: `apps/scrape/src` under
`exactOptionalPropertyTypes` gives 14 errors. Four are in `failure.ts`, which
`list/parse.ts`, `review/parse.ts` and `book/parse.ts` import. `tsc` checks
every imported file, so reusing the parsers would fail `apps/scrape-fx`'s check.
`noUnusedLocals`/`noUnusedParameters` raise only one error, in `run.test.ts`,
which the new app won't import. **fetched**: `tsc -p` on a `/tmp` tsconfig that
extends the root one, over the repo's `apps/scrape/src`.

Options for how two tsconfigs coexist:

| Option                                                             | Verdict                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Root excludes `apps/scrape-fx`; `check` runs a second `tsc -p`** | Recommended. Two lines change, and `apps/scrape` sees no new options. Run in `/tmp`: root `tsc` passed, `bun run --cwd apps/scrape-fx check` failed with exit 1 on an Effect error, and with `--filter scrape-fx` it also exits 1. **fetched** |
| Project references (`tsc -b`)                                      | Needs `composite`, declaration emit and `rootDir` per project. The repo's single `noEmit` setup has none of these. More config for no gain at this size. **unverified** (not tried)                                                            |
| One root tsconfig with the Effect plugin                           | Root `tsc` ignores plugins, and the diagnostics CLI would then also check `apps/scrape`. That breaks "rules for the new app only".                                                                                                             |

## 5. Testing with `bun test`

- `@effect/vitest` 4.2.0 exists: peers `effect ^4.2.0`, `vitest >=5 <6`. It
  provides `it.effect` (scoped, with `TestClock` + `TestConsole`), `it.live`,
  `layer(...)`, `flakyTest`, `prop`, and re-exports `vitest`. **fetched**:
  [internal.ts](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/vitest/src/internal/internal.ts),
  where `TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer())`.
- It does **not** run under `bun test`. Bun replaces `vitest` imports with its
  own shim:
  - importing `assert` gives "Export named 'assert' not found"
  - `it.effect` gives "`V.TestRunner.getCurrentSuite` undefined" **fetched**
    (run). Bun also installs `vitest` 5 plus vite/rolldown as an auto-installed
    peer. Don't add it.
- No Bun-native helper in the Effect repo: `grep -rl "bun:test"` over the tag
  found nothing. **fetched**.
- What works (run under `bun test`, type-checked, 0 language-service
  diagnostics): **fetched**.

```ts
import { test } from "bun:test";
import { Effect, Layer, type Scope } from "effect";
import { TestClock, TestConsole } from "effect/testing";

const TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer());
export const effectTest = <A, E>(
  name: string,
  body: () => Effect.Effect<
    A,
    E,
    TestClock.TestClock | TestConsole.TestConsole | Scope.Scope
  >,
) =>
  test(name, () =>
    Effect.runPromise(body().pipe(Effect.scoped, Effect.provide(TestEnv))),
  );
```

What the run showed:

- `Effect.forkChild(Effect.sleep("1 hour"))` + `TestClock.adjust("1 hour")` +
  `Fiber.join` finishes in under 100 ms of wall time.
- Test layers: `Effect.provide(Pages.fake)`, where `Pages` is a
  `Context.Service` with a static `Layer.succeed` fake, replaces the service.
- A failing `expect` inside `Effect.sync` fails the test with Bun's normal diff.
- Cron on the test clock, from 00:00Z over 6 h, for "minute 4 of every second
  hour":
  - `Effect.schedule(tick, Schedule.cron("4 */2 * * *", "UTC"))` fires at 00:04,
    02:04, 04:04. No run at start, as `cron.ts` does today.
  - `tick.pipe(Effect.repeat(...))` runs once at 00:00 first.
- Root `bun test` picks up `apps/scrape-fx/src/*.test.ts` and resolves `effect`
  from the app's `node_modules`.
- Open: how `Schedule.cron` treats a fire time that passes while the previous
  run is still going (`cron.ts` skips it and logs). **unverified**.

## 6. Reference sources

- Tag `effect@4.2.0` → commit `b16fde22dd9a`, 2026-12-02. **fetched**:
  `gh api repos/Effect-TS/effect/git/matching-refs/tags/effect@4.2`,
  [tree](https://github.com/Effect-TS/effect/tree/effect%404.2.0).
- [`LLMS.md`](https://github.com/Effect-TS/effect/blob/effect%404.2.0/LLMS.md)
  is at the repo root. It is generated from
  [`ai-docs/src`](https://github.com/Effect-TS/effect/tree/effect%404.2.0/ai-docs)
  (`pnpm ai-docgen`); `effect/ui` guides have nested `LLMS.md` files.
  **fetched**.
- Migration:
  [`MIGRATION.md`](https://github.com/Effect-TS/effect/blob/effect%404.2.0/MIGRATION.md)
  plus `migration/*.md`. The
  [v3-to-v4 rename map](https://github.com/Effect-TS/effect/blob/effect%404.2.0/migration/v3-to-v4.md)
  is 17,269 lines. These are not in the npm package; the clone has them.
  **fetched**.
- The npm package ships `AGENTS.md`/`CLAUDE.md` (equal to `LLMS.md`) and
  `ai-docs/`. **fetched**.
- Local clone:
  `git clone --depth 1 --branch effect@4.2.0 --single-branch https://github.com/Effect-TS/effect.git ~/.cache/effect-4.2.0`,
  100 MB. **fetched** (run).

## 7. Minimal "hello" on Bun

Run in `/tmp`, **fetched**:

```ts
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  yield* Effect.log("hello");
  yield* Effect.sleep("3 seconds");
}).pipe(Effect.onInterrupt(() => Effect.log("interrupted, finalizer ran")));

BunRuntime.runMain(program);
```

- `bun hello.ts` logs through the pretty logger and exits 0.
- SIGTERM after 1 s logged "interrupted, finalizer ran" and exited **130**.
  **fetched** (run).

How `runMain` works, from the source (**fetched**):

- `BunRuntime.runMain` is `@effect/platform-node-shared/NodeRuntime.runMain`
  ([BunRuntime.ts](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/platform/bun/src/BunRuntime.ts)).
- It adds `SIGINT` and `SIGTERM` listeners that call `fiber.interruptUnsafe`,
  and removes them when the fiber exits. It calls `process.exit(code)` only
  after a signal or on a non-zero code
  ([NodeRuntime.ts](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/platform/node-shared/src/NodeRuntime.ts)).
- [`Runtime.makeRunMain`](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/src/Runtime.ts)
  logs non-interrupt failures unless `disableErrorReporting`, and keeps the
  process alive with a long `setInterval` while the fiber runs.
- `defaultTeardown` exit codes: success 0; failure 1; interrupt-only 130, or the
  largest `Runtime.InterruptExitCode` annotation.
- Options: `disableErrorReporting`, `teardown`. The JSDoc also mentions
  `disablePrettyLogger`, but the 4.2.0 type has no such option (doc drift).
- A long-running service can use `Layer.launch(layer)` as `main`. **fetched**:
  [10_run-main.ts](https://github.com/Effect-TS/effect/blob/effect%404.2.0/ai-docs/src/01_effect/06_running/10_run-main.ts).

## Open points

- How `Schedule.cron` handles a fire time that passes during a run.
