# MemoFlow quality tools: Oxfmt + Oxlint / ESLint residual

**Effective after the two independent CI-verified migration PRs.** The
GitHub Actions `Lint` job remains one required job and retains the same
`workspace:lint`, `workspace:format`, `workspace:sync`, and governance receipt
identities. No branch-protection or `CI Check` condition is bypassed.

## Canonical format

- `.oxfmtrc.json`, `oxfmt@0.83.0` are the formatter source of truth.
- `pnpm format:check`, `pnpm format`, and `pnpm format:changed` retain the
  Git-managed file selection,
  `--all` / `--changed` / `--write`, strict exit codes, and the versioned
  `quality-fmt-receipt-v1` with `tool: oxfmt`.
- Format and lint read `ignorePatterns` from `.oxfmtrc.json` when selecting files.
- The first migration accepted 69 Prettier-clean files with mechanical Oxfmt
  differences. Nx 23.3 also detects Oxfmt for `nx format` and generators.

## Canonical lint

Run `pnpm lint` for the **full** CI lint behavior. The hybrid script starts
both mandatory checks concurrently and fails the entire operation if either
fails:

1. `@nx/oxlint@24.1.1` + `oxlint@1.98.0` use the inferred `lint-oxc`
   target on all Nx projects. Nx batches project targets into one Rust Oxlint
   invocation. This includes generic JS/TS correctness and the Nx
   `enforce-module-boundaries` JS bridge.
2. `tools/quality/eslint-residual.mjs` invokes the existing ESLint 10 config
   (`eslint@10.17.0`, `typescript-eslint@8.76.0`) on its uncovered rule owners
   only. It selects all Vue SFCs and JSON files under `packages/patterns/`
   from tracked and non-ignored new local files. Oxlint checks Storybook,
   product-time TS/TSX and application-test imports as detailed below.

The Nx boundary policy has **35 scoped/layered/tiered constraints**. The single
source of truth is [`tools/quality/nx-boundary-policy.mjs`](../../tools/quality/nx-boundary-policy.mjs):
both `eslint.config.ts` and the derived Oxlint bridge blocks in `.oxlintrc.json`
consume it, and the runtime gate no longer imports `eslint.config.ts`.
`tools/quality/sync-oxlint-boundary.mjs` **generates** the Oxlint bridge blocks
from that policy: `--write` renders the base rule and every file-scoped
override into `.oxlintrc.json`, and `--check` fails closed when the checked-in
file drifted (including `checkDynamicDependenciesExceptions`). The runtime
gate runs the same check. Edit `nx-boundary-policy.mjs` only, then run
`node ./tools/quality/sync-oxlint-boundary.mjs --write`; never hand-edit the
derived `.oxlintrc.json` boundary blocks. A negative-control test suite covers forbidden imports,
allowed engine exceptions, Vue `v-for :key`, product-time restrictions, and
Storybook.

## File-level fast feedback (`check:focus`, #1752 slice A)

`pnpm check:focus` is the local pre-commit smoke, not a merge gate. It runs
`fmt --check --changed` and then `tools/quality/lint.mjs --files`, which is
**Oxlint-first**:

1. Oxlint checks changed script files and Vue SFCs in one batch.
2. ESLint checks Vue SFCs and JSON under `packages/patterns/`. JSON goes
   directly to ESLint. Both steps skip empty batches and propagate failures.

`pnpm lint:affected` uses the same residual selector within the selected
projects. Projects with a `lint` target but no `lint-oxc` target still run
ESLint on the whole project.

A per-file list cannot prove a structural change, so the runner **falls back to
the authoritative full hybrid lint** (`lint.mjs --workspace`) for:

- untracked files (raw Oxlint would otherwise miss them, and it lacks the Nx
  project graph needed for reliable module-boundary checks on new files),
- deletions and renames (the project graph moved),
- config/boundary-source edits (`eslint.config.*`, `.oxlintrc.json`,
  `oxlint.config.*`, `nx.json`, any `project.json`, `tsconfig*.json`, and the
  `tools/quality` policy/residual/entry modules),
- an empty change set (avoids a false green when change detection yields
  nothing).

Deliberate divergence from Nx affected: the file-level lane is a git-file-set
smoke. It runs neither typecheck nor tests and does not consult the project
graph; structural fallback runs the full **lint** only. CI owns merge checks.
See the [agent workflow](../../AGENTS.md#verify-and-deliver) for local verification.
On a pure tracked-modification set the non-residual fast path runs
Oxlint only (~1 s for a handful of files, ~1.1 s for 20 files vs ~1.4 s for the
old ESLint-only lane locally); residual files pay the Oxlint batch on top of
ESLint (~0.9 s extra) in exchange for faster generic checks and full residual
coverage.

## Incremental auto-fix (`lint:fix`, #1752 slice C)

`pnpm lint:fix` is the changed-file companion to `check:focus`. It reuses the
single slice A/B classifier — `planFileLint` / `planFiles` / `detectFallback`
and `isResidual` — so there is no second scope judgement, and it is
**Oxlint-first**:

1. `oxlint --fix` processes the changed script and Vue files.
2. `eslint --fix` then repairs **only the residual files** whose owner rules
   Oxlint cannot fix (the same `isResidual` set as the check lanes).

The same plan is then **re-checked** through `lint.mjs --files`. `--fix` leaves
unfixable diagnostics in place, so an ESLint-only error that cannot be repaired
still fails the run with a non-zero exit code instead of a silent green. The
narrow path only ever passes the changed files to either engine, so it cannot
rewrite files outside the change set (proved by `git status`).

A per-file fix list cannot prove a structural change, so untracked files,
deletions, renames and config/boundary-source edits fall back to the
authoritative full fix (`runFullFix`: `oxlint --fix --all`, then the
pre-existing ESLint `lint --all --fix`). An empty change set is a no-op — there
is nothing to fix, and rewriting the whole workspace would be the wrong kind of
change. `pnpm lint:fix:all` keeps the pre-slice full ESLint fix
(`nx run-many -t lint --all --fix`) as the explicit rollback entry; the CI
`Lint` gate still runs the full hybrid **check** and is unchanged.

## Rule coverage and ESLint retirement (#1753)

The [hybrid lint tests](../../tools/quality/__tests__/hybrid-lint.test.mjs) compare
representative inputs on the versions above. Each pair gives the CLI exit codes
for the allowed sample first and the forbidden sample second.

| Rule                                | Allowed / forbidden                                                 | ESLint                                     | Oxlint                                               |
| ----------------------------------- | ------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------- |
| Vue template                        | `v-for` with / without `:key`                                       | 0 / 1 (`vue/require-v-for-key`)            | 0 / 0 (missed violation)                             |
| Storybook                           | Valid story / missing default export                                | 0 / 1                                      | 0 / 1 (both report `storybook/default-exports`)      |
| Product time                        | `@memoflow/time` / two private bindings and three `toLocale*` calls | 0 / 1 (five `no-restricted-syntax` errors) | 0 / 1 (five `product-time/no-private-format` errors) |
| AI and repository application tests | Testing seam / private API or infrastructure import                 | 0 / 1                                      | 0 / 1 (both report `no-restricted-imports`)          |
| patterns manifest                   | Original / extra unused dependency                                  | 0 / 1 (`@nx/dependency-checks`)            | No JSON input                                        |

The Storybook JS plugin uses the ten recommended story rules. The tests compare
that configuration and exercise the default export rule. The local
[product-time plugin](../../tools/quality/product-time.mjs) checks TS/TSX in app-vue
layouts, ai-ui and app-react. Tests, `*.stories.*` and the app-react product-time
helper are exempt. Vue files still use ESLint for SFC-specific checks.

The JS plugins do not supply the missing template and JSON parser coverage.
The manifest probe passes modified JSON to ESLint via `--stdin-filename` using
`packages/patterns/package.json`. Reporting the injected dependency by name
confirms that the [nested config](../../packages/patterns/eslint.config.mjs) loads
with `jsonc-eslint-parser`. Oxlint exits nonzero on the original manifest with
`No files found to lint`. That exit gives no dependency diagnosis.

Keep ESLint and the full fix fallback. Reassess when a replacement catches the
Vue violation and checks the nested manifest while accepting both clean inputs.
Before removing dependencies, compare diagnostics and exits across file, affected,
full, fix and CI runs. Compare edits and second-run idempotence for fixes too.
The representative story probe does not establish fix parity for all ten rules.

## Historical baseline (WSL, warm store, no Nx task cache)

| Command                                            |          Observed |
| -------------------------------------------------- | ----------------: |
| Previous full ESLint, 50 projects                  |             ~41 s |
| Nx Oxlint batch, 50 projects                       | ~3 s Nx execution |
| Residual ESLint, ~1,030 files                      |             ~10 s |
| Complete hybrid lint (both required)               |             ~12 s |
| Previous full Prettier format, 5,535 managed files |             ~61 s |
| Oxfmt full format, 5,545 managed files             |              ~7 s |

These are **local tool-run times**, not full GitHub Actions job durations.
CI still pays for checkout/install, Nx sync and governance tests. Compare
real PR/Main runs only at identical revision/test scope and note cold cache.

## Intentional limitation

Extend the residual selection and characterization tests for new ESLint-only
rules. Recheck the Nx JS bridge and the negative controls on tool upgrades.

Useful commands:

```sh
pnpm lint
pnpm lint:oxc
pnpm lint:residual
pnpm lint:fix        # incremental: Oxlint --fix then residual ESLint --fix
pnpm lint:fix:all    # full explicit ESLint fix (rollback entry)
pnpm check:focus
node ./tools/quality/lint.mjs --files <paths…>   # explicit file-level run
node ./tools/quality/lint.mjs --fix --files <paths…>  # explicit file-level fix
pnpm format:check
node --test tools/quality/__tests__/*.test.mjs
```

References: [Nx Oxlint](https://nx.dev/docs/technologies/oxlint/introduction),
[Oxfmt migration](https://oxc.rs/docs/guide/usage/formatter/migrate-from-prettier),
[Nx formatter selection](https://nx.dev/docs/reference/code-formatting).
