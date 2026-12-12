# Tooling

The toolchain: what each tool, setting and file is for, how `bun run ci`, the
GitHub workflow and VS Code agree, and how to set up the same in another repo.

## Reproduce in another repo

```bash
# copy, then edit the paths in each (apps/*, fixtures, data/)
cp package.json tsconfig.json dprint.json .oxlintrc.json .markdownlint-cli2.jsonc ../other/
mkdir -p ../other/.vscode ../other/.github/workflows
cp .vscode/extensions.json .vscode/settings.json .vscode/oxlint.mjs ../other/.vscode/
cp .github/workflows/unit.yml ../other/.github/workflows/
# in ../other: the devDependencies and scripts are package.json's; then
bun install && bun run ci
```

Then the VS Code steps in [VS Code](#vs-code).

## The gate: `bun run ci`

One command gates every commit, at the root (the only one). Its steps stop at
the first failure (`&&`):

| Step    | Script      | Runs                                                 | Config                                 |
| ------- | ----------- | ---------------------------------------------------- | -------------------------------------- |
| Format  | `fmt:check` | `dprint check`                                       | `dprint.json`                          |
| Lint TS | `lint:ts`   | `effect-tsgo oxlint -f unix`                         | `.oxlintrc.json` (and `tsconfig.json`) |
| Lint Md | `lint:md`   | `markdownlint-cli2 "**/*.md"`                        | `.markdownlint-cli2.jsonc`             |
| Types   | `check`     | `effect-tsgo tsc -p tsconfig.json`                   | `tsconfig.json`                        |
| Tests   | `test`      | `bun test` in `apps/scrape/`                         | none (Bun's defaults)                  |
| Schema  | `cue`       | `cue vet check-goodreads.cue goodreads-example.json` | `cue/`                                 |

`bun run fmt` fixes what can be fixed, in this order, and keeps going after a
failure (`;`): `effect-tsgo oxlint --fix`, `markdownlint-cli2 --fix "**/*.md"`,
`dprint fmt`. The linters' fixes come first, so dprint has the last word on
layout.

oxlint's warnings (145 on 2026-12-10, all Effect rules) don't fail `ci`; its
errors do.

## Tools and versions

Every tool is an exact `devDependency` of the root `package.json`, resolved in
the one `bun.lock`; cue is the exception.

| Tool              | Version             | Why                                                                                                                                                       |
| ----------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bun               | 1.4.4               | Runtime, package manager, test runner. `packageManager` in `package.json`; GitHub's `setup-bun` reads it, the image is `oven/bun:1.4.4-debian`            |
| TypeScript        | 7.0.2               | The compiler; Effect's rules on TS 7 come from `@effect/tsgo`. Run only through `effect-tsgo`                                                             |
| `@effect/tsgo`    | 0.74.4              | Effect's builds of tsc and oxlint with the Effect rules, run without patching `node_modules`. Supports TS 7.0.2, oxlint 1.93–1.96, tsgolint 7.0.2006/2009 |
| oxlint            | 1.96.0              | The TS linter (ESLint removed): Effect's own repo lints with it                                                                                           |
| oxlint-tsgolint   | 7.0.2009            | oxlint's type-aware rules, on TS 7; the Effect rules are type-aware                                                                                       |
| dprint            | 0.66.1              | One formatter for TS, JSON, Markdown, HTML and YAML (Prettier removed); Effect's repo formats with it                                                     |
| markdownlint-cli2 | 0.24.1              | Markdown structure dprint doesn't check: duplicate headings, bare URLs, unlabeled fences                                                                  |
| markdownlint      | 0.42.1              | Only for its `style/prettier` preset; pinned to the version markdownlint-cli2 depends on (`bun.lock`), bumped with it                                     |
| `@types/bun`      | 1.4.4               | Bun's types, at bun's version                                                                                                                             |
| cue               | v0.17.1 (CI, image) | Checks the CUE example in `ci` and every `goodreads.json` a run writes. Not an npm package: `setup-cue` on GitHub, a pinned image in the Dockerfile       |

Bump `@effect/tsgo`, `typescript`, `oxlint` and `oxlint-tsgolint` together,
within the table in `node_modules/@effect/tsgo/README.md` ("Supported Package
Versions"); markdownlint with markdownlint-cli2.

## Config files

All at the root, where every CLI and every editor extension finds them by
default, with no flags (why not `.config/`:
[the trials](#the-2026-12-10-trials)).

### `dprint.json`

- `lineWidth: 120`, `indentWidth: 2`, `newLineKind: lf`, and the `typescript`
  block (`semiColons: asi`, `quoteStyle: alwaysDouble`, `trailingCommas: never`,
  `operatorPosition: maintain`, `arrowFunction.useParentheses: force`) and
  `incremental: false`: Effect's `dprint.json` at `effect@4.2.0`, the app's
  style since it was written; kept so the app's code didn't change in the move.
- `markdown`: `lineWidth: 80` and `textWrap: always`, so the docs keep their
  shape (already wrapped at 80: [the trials](#the-2026-12-10-trials));
  `wrapCodeSpans: false`, so a command in a code span is never split across
  lines.
- `markup` (HTML) and `yaml`: `printWidth: 80`, Prettier's width. The HTML
  plugin rewraps inline text too (its default).
- `excludes`: see [Exclusions](#exclusions). Gitignored files are excluded by
  default.
- `plugins`: pinned by URL and version, so every machine downloads the same
  plugin. Markdown 0.31.1, for `wrapCodeSpans`.

### `.oxlintrc.json`

- `extends` `@effect/tsgo`'s `recommended` preset: it turns on type-aware
  linting (`options.typeAware`) and the `effecttsgo` plugin, Effect's rules as
  warnings.
- `plugins`, `categories` (`correctness`, `suspicious`, `perf` as errors) and
  `rules`: Effect's own base config at `effect@4.2.0`
  (`packages/tools/oxc/oxlintrc.json`), without its `effect/*` rules: that
  plugin (`@effect/oxc`) is not published.
- `ignorePatterns`: see [Exclusions](#exclusions).
- `overrides`: no `no-unsafe-type-assertion` in the domain code and the test
  helpers, which use type assertions; no `strict-effect-provide` in tests, each
  its own entry point.
- Only `effect-tsgo oxlint` reads it: the stock `oxlint` stops with
  `Unknown plugin: 'effecttsgo'`. That is why VS Code runs it through
  `.vscode/oxlint.mjs`.

### `.markdownlint-cli2.jsonc`

- `extends: "markdownlint/style/prettier"`: turns off the rules a formatter owns
  (line length, list and indent style); it fits dprint's output too.
- `gitignore: true`: no `node_modules/` or `data/`.
- `ignores`: the vendored skills, `.agents/**` and `.claude/skills/**` (the
  latter are symlinks into the former, and globbing follows them).

### `tsconfig.json`

- The one tsconfig: `include: ["apps/*/src"]`.
- `module: Preserve`, `moduleResolution: bundler`, `allowImportingTsExtensions`,
  `noEmit`, `types: ["bun"]`: Bun runs the `.ts` files as they are; nothing is
  built.
- `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`,
  `noUnusedParameters`: Effect's strictness and more.
- `plugins: [{ "name": "@effect/language-service", "diagnostics": false }]`:
  Effect's diagnostics come from oxlint only, as Effect's Oxlint setup guide
  says, so no rule runs twice.

### `package.json`

The tools' versions and every script but the Docker ones (the `Justfile`'s): the
scripts above, `setup`, `browser:install`, `browser:list`, and the app's
commands, `scraper` and `e2e`, run in `apps/scrape/`. Workspaces `apps/*`, one
lockfile; the app's `package.json` has no scripts.

### `.github/workflows/unit.yml`

On every push: `setup-bun` (version from `package.json`), `setup-cue` v0.17.1,
`bun run setup --frozen-lockfile` (install, then the pinned Playwright's
Chromium with its libraries, for the tests), then `bun run ci`.

### `.vscode/`

`extensions.json`, `settings.json` and `oxlint.mjs`: see [VS Code](#vs-code).

## Exclusions

Neither formatted nor linted:

| Path                              | dprint     | oxlint         | markdownlint | Why                                        |
| --------------------------------- | ---------- | -------------- | ------------ | ------------------------------------------ |
| `.agents/`, `.claude/skills/`     | `excludes` | `**/.*`        | `ignores`    | Vendored skills, hash-pinned in their lock |
| `skills-lock.json`, `bun.lock`    | `excludes` | no TS          | no Markdown  | Written by tools                           |
| `apps/*/fixtures/`                | `excludes` | ignorePatterns | no Markdown  | Saved Goodreads pages, kept as saved       |
| `goodreads*.json`                 | `excludes` | no TS          | no Markdown  | The published data, git's copy of S3       |
| `cue/*-example.json`              | `excludes` | no TS          | no Markdown  | The CUE example, a sample of the data      |
| `data/`, `node_modules/`, secrets | gitignored | ignorePatterns | `gitignore`  | Local, volatile or not ours                |

oxlint's `**/.*` also skips every dot folder (`.vscode/`, `.github/`); dprint
formats those.

## Local, GitHub and VS Code agree

What keeps them the same:

- **Same configs:** the root files above, read by the CLIs, the workflow and the
  extensions, with no flags or copies.
- **Same versions:** `bun.lock`, installed with `--frozen-lockfile` on GitHub;
  dprint's plugins pinned by URL. In VS Code, the extensions run the workspace's
  binaries: dprint from `node_modules` (the dprint extension prefers it), oxlint
  through `.vscode/oxlint.mjs`, TypeScript from `js/ts.tsdk.path`.
- **Same exclusions:** in the configs, not in scripts or the workflow.

What could make them drift:

- **Local bun or cue not the pinned version.** On this machine on 2026-12-10:
  bun 1.4.5 (pinned 1.4.4) and cue v0.18.0 (CI and image v0.17.1).
- **A partial bump:** `@effect/tsgo` with a TS, oxlint or tsgolint version it
  doesn't support; markdownlint without markdownlint-cli2.
- **The markdownlint extension bundles its own engine**, not the workspace's:
  its README cited markdownlint v0.42.2 on 2026-12-10, the root pins 0.42.1.
- **TS 7 in VS Code is the stock build**, the CLI the Effect build: the same
  7.0.2 and, with the plugin's diagnostics off, the same errors. Until the
  workspace version is picked, the editor's TS 7 may be another build.
- **Editor excludes:** the CLIs exclude by glob; whether each extension skips a
  vendored file opened by hand is unchecked.
- **User settings** that beat the workspace's: see
  [User settings to check](#user-settings-to-check).
- **An extension missing or the folder untrusted:** the Oxc extension runs no
  binary in an untrusted workspace (Restricted Mode).
- **`ci` on GitHub runs on Linux,** with Linux builds of the same versions; a
  difference between platforms shows up only there.

## VS Code

### Extensions (`.vscode/extensions.json`)

| Extension                        | For                                                                 |
| -------------------------------- | ------------------------------------------------------------------- |
| `dprint.dprint`                  | Formatting, with `dprint.json` and the workspace's dprint           |
| `DavidAnson.vscode-markdownlint` | Markdown warnings and fixes, with `.markdownlint-cli2.jsonc`        |
| `oxc.oxc-vscode`                 | oxlint's warnings and fixes, with `.oxlintrc.json`                  |
| `TypeScriptTeam.native-preview`  | TypeScript 7 as the language service (the "TypeScript 7" extension) |

Unwanted: `esbenp.prettier-vscode`, `dbaeumer.vscode-eslint`.

**TypeScript 7 needs an extension** (checked 2026-12-10):

- The TypeScript 7.0 announcement: "VS Code has a dedicated extension for
  TypeScript 7 that you can use today" and "In the coming weeks support for
  TypeScript 7 will ship as part of VS Code itself"
  ([devblogs](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)).
- No built-in support yet: the release notes of
  [1.149](https://code.visualstudio.com/updates/v1_149) and
  [1.150](https://code.visualstudio.com/updates/v1_150) and VS Code's
  [TypeScript docs](https://code.visualstudio.com/docs/languages/typescript)
  don't mention TS 7.
- The extension, now named "TypeScript 7", is switched on by
  `js/ts.experimental.useTsgo` and takes a local package directory in
  `js/ts.tsdk.path`
  ([Marketplace](https://marketplace.visualstudio.com/items?itemName=TypeScriptTeam.native-preview)).
- `@effect/tsgo`'s own `setup --vscode` (run on a scratch copy) proposes the
  same settings, plus a `prepare` script that patches `node_modules` (not used
  here).
- TS 7 has no stable API for language service plugins: the announcement
  recommends it "in scenarios where language server plugins are not required".
  So the Effect plugin in `tsconfig.json` is inactive in the editor; Effect's
  rules show through oxlint instead, as in `ci`. Effect's quick fixes and
  completions in the editor would need `effect-tsgo patch --typescript`, which
  rewrites `node_modules`.

### Settings (`.vscode/settings.json`)

- `editor.defaultFormatter: dprint.dprint`, and the same **per language**
  (`[markdown]`, `[typescript]`, `[javascript]`, `[json]`, `[jsonc]`, `[yaml]`,
  `[html]`): "language-specific user settings override non-language-specific
  workspace settings"
  ([VS Code docs](https://code.visualstudio.com/docs/configure/settings)), so a
  user's `[markdown]` Prettier would beat a general workspace dprint. Per
  language, the workspace wins ("Workspace settings … override user settings").
  The markdownlint extension registers as a Markdown formatter too, so naming
  dprint also picks between them.
- `editor.formatOnSave: true`: saving runs dprint.
- `editor.codeActionsOnSave`: `source.fixAll.oxc` and
  `source.fixAll.markdownlint`, the fixes `bun run fmt` makes, before the
  formatter, as in `fmt`; `source.organizeImports: never`, because dprint sorts
  imports and TypeScript's sort could disagree.
- `oxc.path.oxlint: ./.vscode/oxlint.mjs`: the extension starts this path with
  `--lsp` (relative to the workspace folder; a `.mjs` path runs with Node), and
  it runs `effect-tsgo oxlint --lsp`. Checked on 2026-12-10 over LSP: it gives
  the same warnings as `bun run lint:ts` on three files (2, 1 and 21 warnings);
  the stock oxlint gave none and showed the `Unknown plugin` error.
- `js/ts.experimental.useTsgo: true`,
  `js/ts.tsdk.path: ./node_modules/typescript`,
  `js/ts.tsdk.promptToUseWorkspaceVersion: true`: TypeScript 7, the workspace's
  7.0.2; VS Code offers to switch to it.
- `cSpell.words`: kept from before.

### User settings to check

Checked on the operator's machine on 2026-12-10, by name:

- `editor.defaultFormatter` is Prettier, and `[markdown]` and `[typescript]`
  name Prettier: overridden by the workspace's per-language dprint.
- `editor.codeActionsOnSave` has `source.organizeImports: explicit`: the
  workspace sets it to `never`.
- `editor.formatOnSave` is `true`: the same as the workspace.
- `[yaml]` names no formatter (the general Prettier would apply): the
  workspace's `[yaml]` names dprint. `[typescriptreact]` doesn't matter (no
  `.tsx` here).
- Installed: Prettier and ESLint (unwanted here; disable them for the
  workspace); not installed: dprint, Oxc, TypeScript 7.

In another repo or on another machine, look for the same: a formatter named in a
`[language]` block of the user settings, and code actions on save.

### Checking the editor

By hand:

1. Install the recommended extensions (Extensions view, "Workspace
   Recommendations"); disable Prettier and ESLint for the workspace.
2. Trust the folder; run "TypeScript: Select TypeScript Version" and pick the
   workspace version (7.0.2).
3. Misformat a `.md`, `.ts`, `.html` and `.yaml` file and save each: then
   `git diff` is empty, as after `bun run fmt`.
4. The Problems panel shows the same warnings and errors as `bun run ci`.

## The 2026-12-10 trials

Run before the move from Prettier and ESLint to dprint and oxlint:

- **dprint matched Prettier on 13 of 14 root Markdown files**; the 14th differed
  in one table's padding (`docs/scrape-stability.md`, reformatted in its own
  commit). So the move to dprint left the docs' shape as it was.
- **`wrapCodeSpans` splits commands unless off.** Hence `wrapCodeSpans: false`.
- **markdownlint's Prettier preset passed on dprint's output.** So its config
  stayed as it was.
- **dprint 0.66.1 and 0.66.3 apply `excludes` from `.config/` only as `../`
  patterns,** against its docs. So the configs stay at the root.
- **markdownlint-cli2 works from `.config/` only with `--config`.**

A shared config source across repos and `.config/` are in `thoughts/BACKLOG.md`
(`shared-tooling`).
