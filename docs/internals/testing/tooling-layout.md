# Test and lint tooling layout

Issue #1894 consolidated the fragmented `tools/test*` directories and the four
lint entrypoints into one documented layout.

## `tools/test/` — the single test tooling home

| Path                                                                                                                         | Owner                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools/test/failure-matrix.{mjs,json}`                                                                                       | Failure-scenario → behaviour-test binding gate (`nx run memoflow:test:failure-matrix:check`). The manifest keeps `HARD-7101` as provenance; the ticket-scoped script names are gone. |
| `tools/test/test-target-governance.mjs`                                                                                      | Keeps the generated Nx test targets in sync with the project files.                                                                                                                  |
| `tools/test/system-v2/`                                                                                                      | Test System V2: inventory, architecture review registry, oracle, shard planning, e2e ownership. The Nx project name stays `test-system-v2`; only the directory moved.                |
| `tools/test/nx-test-system/`                                                                                                 | The `@memoflow/nx-test-system` Nx plugin that owns the `sync-test-targets` generator.                                                                                                |
| `tools/test/local-docker-pm-cleanup.mjs`, `tools/test/cleanup-local-docker-pm-data.mjs`                                      | Local Docker product-manager cleanup helpers (previously `tools/testing/`).                                                                                                          |
| `tools/test/storybook-*.mjs`, `tools/test/run-storybook-browser.mjs`, `tools/test/seed-test-user.ts`, `tools/test/fixtures/` | Storybook browser runner and shared test fixtures.                                                                                                                                   |

The issue-specific `hard-7103-*` scripts were one-off acceptance harnesses with
no target, workflow or documentation reference, so they are retired. The
`hard-7101-*` script had been promoted into the live `governance-check` gate, so
it was renamed (not removed) to keep the gate.

## `tools/quality/lint.mjs` — one lint CLI

The four entrypoints (`lint-hybrid`, `lint-affected`, `lint-files`, `lint-fix`)
are one script with one scope flag:

```sh
node ./tools/quality/lint.mjs --workspace   # fail-closed full-workspace gate (pnpm lint)
node ./tools/quality/lint.mjs --affected    # affected / --project scope (pnpm lint:affected)
node ./tools/quality/lint.mjs --files       # changed-file fast feedback (pnpm check:focus)
node ./tools/quality/lint.mjs --fix         # apply fixes, then re-check the same scope
```

Every scope runs the same two engines in the same order (Oxlint first, then
ESLint on the residual files Oxlint cannot parse), and every scope prepares the
Nx project graph first so the `@nx/enforce-module-boundaries` rule never skips
itself. A narrow scope that cannot prove a structural change falls back to the
full workspace gate.

## `tools/quality/sync-oxlint-boundary.mjs` — generated Oxlint bridge

`tools/quality/nx-boundary-policy.mjs` owns the module-boundary policy.
`.oxlintrc.json` is a **generated** artifact: the boundary rule and every
file-scoped override are rendered from the policy.

```sh
node ./tools/quality/sync-oxlint-boundary.mjs --write   # regenerate
node ./tools/quality/sync-oxlint-boundary.mjs --check   # fail closed on drift
```

## Workspace package resolution

Every workspace package publishes a `@memoflow/source` export condition that
points at its TypeScript sources. The package export map is therefore the
single source of truth for workspace package resolution — there is no
per-package alias table and no `paths` map for `@memoflow/*` specifiers.

Each consumer activates that export map in the way it supports:

- TypeScript reads the sources through `customConditions`
  (`tsconfig.workspace-src.json`). A project that typechecks against the
  published declarations clears the condition (`customConditions: []`), so the
  `types` condition resolves the built package instead.
- Vite and Vitest use the alias entries rendered from the same export maps
  (`workspace-resolution.ts` → `createWorkspaceAliasEntries`). The alias form
  is used instead of the export condition because Vite's condition list is
  shared with its dependency pre-bundling, where an extra condition changes
  how third-party packages resolve.
- Playwright's TypeScript transform does not support export conditions, and
  neither does the `tsx` runtime (the API dev server and its integration
  fixtures), so both use the generated path map
  `tsconfig.workspace-paths.json`.

```sh
node ./tools/build/generate-workspace-paths.mjs --write   # regenerate
node ./tools/build/generate-workspace-paths.mjs --check   # fail closed on drift
```

A workspace package must declare every workspace package it imports; the
export condition resolves through `node_modules`, so an undeclared dependency
is (correctly) not resolvable.
