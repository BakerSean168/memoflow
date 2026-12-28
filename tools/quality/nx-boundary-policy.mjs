/**
 * Single source of truth for the Nx module-boundary policy.
 *
 * Both the authoritative ESLint config (eslint.config.ts) and the experimental
 * Oxlint JS bridge (.oxlintrc.json, validated by tools/quality/oxlint-policy.mjs)
 * derive the boundary rule from this module. It intentionally has no imports so
 * the runtime lint gate can load it without importing the ESLint plugin graph.
 *
 * Editing rules:
 *  - Change depConstraints / allow / checkDynamicDependenciesExceptions ONLY here.
 *  - File-scoped relaxations live in boundaryAllowOverrides as extra \`allow\` entries.
 *  - Do not hand-edit the derived blocks in .oxlintrc.json; the deep-equal guard
 *    fails closed when they drift.
 */
const sharedScopeTags = ['scope:shared', 'scope:patterns'];

/**
 * Feature scopes that must not import each other by default (ADR-033 / M3).
 * 默认拒绝跨 feature 依赖的 scope 列表。
 *
 * Exceptions are expressed as additional tags in onlyDependOnLibsWithTags.
 * 例外通过 onlyDependOnLibsWithTags 显式追加。
 */
export const featureScopeConstraints = [
  {
    // Account UI surfaces consume the shared UI kit plus this scope's own packages.
    sourceTag: 'scope:account',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:account', 'scope:ui'],
  },
  {
    sourceTag: 'scope:ai',
    onlyDependOnLibsWithTags: [
      ...sharedScopeTags,
      'scope:ai',
      'scope:ui',
      'scope:repository',
      'scope:goal',
      'scope:task',
    ],
  },
  {
    sourceTag: 'scope:authentication',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:authentication'],
  },
  {
    sourceTag: 'scope:goal',
    // temporary: schedule shared-kernel until Schedule* contracts are extracted
    onlyDependOnLibsWithTags: [
      ...sharedScopeTags,
      'scope:goal',
      'scope:ui',
      'scope:schedule',
      'scope:scheduler',
    ],
  },
  {
    sourceTag: 'scope:notification',
    // Notification UI surfaces consume the shared UI kit plus this scope's own packages.
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:notification', 'scope:ui'],
  },
  {
    sourceTag: 'scope:routine',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:routine', 'scope:ui'],
  },
  {
    sourceTag: 'scope:repository',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:repository', 'scope:ui'],
  },
  {
    // Schedule surfaces consume the shared UI kit plus this scope's own packages.
    sourceTag: 'scope:schedule',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:schedule', 'scope:ui'],
  },
  {
    sourceTag: 'scope:scheduler',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:scheduler'],
  },
  {
    // Setting surfaces consume the shared UI kit (notification/schedule precedent).
    sourceTag: 'scope:setting',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:setting', 'scope:ui'],
  },
  {
    sourceTag: 'scope:task',
    // Task surfaces consume the shared UI kit plus this scope's own packages.
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:task', 'scope:scheduler', 'scope:ui'],
  },
  {
    sourceTag: 'scope:data-portability',
    // data-portability is an explicit multi-feature host composition root
    onlyDependOnLibsWithTags: [
      ...sharedScopeTags,
      'scope:data-portability',
      'scope:goal',
      'scope:task',
      'scope:routine',
      'scope:notification',
      'scope:setting',
    ],
  },
];

export const moduleBoundaryDepConstraints = [
  {
    // Workspace compositions may consume domain leaves, never each other or implementations.
    sourceTag: 'contracts:workspace',
    onlyDependOnLibsWithTags: ['contracts:workspace-leaf'],
  },
  {
    // shared: pure primitives, cannot depend on anything else
    sourceTag: 'layer:shared',
    onlyDependOnLibsWithTags: ['layer:shared'],
  },
  {
    // infra: technical plumbing, depends on shared only
    sourceTag: 'layer:infra',
    onlyDependOnLibsWithTags: ['layer:shared', 'layer:infra'],
  },
  {
    // domain: business logic + composition root (api/module.ts)
    // domain-server must NOT import infra; this rule allows domain -> infra
    // because composition roots (api/module.ts, electron-entry) live inside
    // domain-tagged packages and need to wire infra implementations.
    // See docs/internals/standards/architecture.md "包内分层说明".
    sourceTag: 'layer:domain',
    onlyDependOnLibsWithTags: ['layer:shared', 'layer:infra', 'layer:domain'],
  },
  {
    // ui: presentation, can consume all layers
    sourceTag: 'layer:ui',
    onlyDependOnLibsWithTags: ['layer:shared', 'layer:infra', 'layer:domain', 'layer:ui'],
  },
  {
    // app: application shells, can consume everything
    sourceTag: 'layer:app',
    onlyDependOnLibsWithTags: [
      'layer:shared',
      'layer:infra',
      'layer:domain',
      'layer:ui',
      'layer:app',
    ],
  },
  {
    // testing: test support libraries may orchestrate shared contracts and
    // infrastructure fixtures (for example database-backed integration setup).
    sourceTag: 'layer:testing',
    onlyDependOnLibsWithTags: ['layer:shared', 'layer:infra', 'layer:testing'],
  },
  {
    // service: standalone deployable service projects.
    // Isolated leaves in the TS graph — may only consume shared contracts, never
    // reach into infra/domain/ui/app. Without this entry @nx/enforce-module-boundaries
    // leaves layer:service source tags unconstrained (default allow-all).
    sourceTag: 'layer:service',
    onlyDependOnLibsWithTags: ['layer:shared'],
  },
  {
    // Issue #1677 Phase 2: `platform:server` marks deployable-only infrastructure
    // (database, migrator). Without an explicit entry Nx leaves the tag
    // unconstrained; this pins the allowed direction so a client or UI package
    // can never be reached from the server platform.
    sourceTag: 'platform:server',
    notDependOnLibsWithTags: ['tier:client', 'tier:ui', 'scope:app-vue', 'scope:app-react'],
  },
  {
    // Platform contracts (including cloud-auth-contracts) only depend on foundational
    // contract primitives; scope:authentication uses the existing feature scope rule.
    sourceTag: 'tier:platform-contracts',
    onlyDependOnLibsWithTags: ['platform:contract-foundation'],
    notDependOnLibsWithTags: ['tier:core', 'tier:client', 'tier:server'],
  },
  // ============ Tier isolation (standard 4-package model) ============
  // Every business domain follows `<x>` / `<x>-client` / `<x>-contracts` / `<x>-ui`
  // and carries one `tier:*` tag per package. `tier:core` is the runtime-neutral
  // contracts tier; client and server tiers must not depend on each other, and
  // neither may reach `tier:ui`. `notDependOnLibsWithTags` also rejects
  // transitive paths, so a banned tier cannot be reached through an intermediary
  // package.
  {
    sourceTag: 'tier:core',
    notDependOnLibsWithTags: ['tier:client', 'tier:server', 'tier:ui'],
  },
  {
    sourceTag: 'tier:client',
    notDependOnLibsWithTags: ['tier:server', 'tier:ui'],
  },
  {
    sourceTag: 'tier:server',
    notDependOnLibsWithTags: ['tier:client', 'tier:ui'],
  },
  {
    sourceTag: 'tier:ui',
    notDependOnLibsWithTags: ['tier:server', 'tier:ui'],
  },
  // ============ Scope-level feature isolation (ADR-033 M3) ============
  ...featureScopeConstraints,
  {
    // UI feature shells may compose multiple domain features.
    sourceTag: 'scope:app-vue',
    onlyDependOnLibsWithTags: [
      ...sharedScopeTags,
      'scope:app-vue',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
    ],
  },
  {
    sourceTag: 'scope:app-react',
    onlyDependOnLibsWithTags: [
      ...sharedScopeTags,
      'scope:app-react',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
    ],
  },
  {
    // App shells / deployables may compose any feature public surface.
    sourceTag: 'scope:web',
    onlyDependOnLibsWithTags: [
      'scope:shared',
      'scope:patterns',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
      'scope:app-vue',
      'scope:app-react',
      'scope:web',
      'scope:desktop',
      'scope:mobile',
      'scope:api',
      'scope:test-utils',
      'scope:tools',
      'scope:meta',
    ],
  },
  {
    sourceTag: 'scope:desktop',
    onlyDependOnLibsWithTags: [
      'scope:shared',
      'scope:patterns',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
      'scope:app-vue',
      'scope:app-react',
      'scope:web',
      'scope:desktop',
      'scope:mobile',
      'scope:api',
      'scope:test-utils',
      'scope:tools',
      'scope:meta',
    ],
  },
  {
    sourceTag: 'scope:mobile',
    onlyDependOnLibsWithTags: [
      'scope:shared',
      'scope:patterns',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
      'scope:app-vue',
      'scope:app-react',
      'scope:web',
      'scope:desktop',
      'scope:mobile',
      'scope:api',
      'scope:test-utils',
      'scope:tools',
      'scope:meta',
    ],
  },
  {
    sourceTag: 'scope:api',
    onlyDependOnLibsWithTags: [
      'scope:shared',
      'scope:patterns',
      'scope:ui',
      'scope:account',
      'scope:ai',
      'scope:authentication',
      'scope:goal',
      'scope:notification',
      'scope:routine',
      'scope:repository',
      'scope:schedule',
      'scope:scheduler',
      'scope:setting',
      'scope:task',
      'scope:data-portability',
      'scope:app-vue',
      'scope:app-react',
      'scope:web',
      'scope:desktop',
      'scope:mobile',
      'scope:api',
      'scope:test-utils',
      'scope:tools',
      'scope:meta',
    ],
  },
  {
    sourceTag: 'scope:ui',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:ui'],
  },
  {
    sourceTag: 'scope:test-utils',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:test-utils', 'scope:tools'],
  },
  {
    sourceTag: 'scope:tools',
    onlyDependOnLibsWithTags: [...sharedScopeTags, 'scope:tools', 'scope:test-utils'],
  },
];

export const moduleBoundaryOptions = {
  enforceBuildableLibDependency: true,
  allow: ['./generated/prisma/**', '@memoflow/test-utils', '@memoflow/test-utils/*'],
  checkDynamicDependenciesExceptions: ['@memoflow/database', '@memoflow/app-vue'],
  depConstraints: moduleBoundaryDepConstraints,
};

/**
 * Files where the boundary rule is intentionally disabled (tooling config).
 */
export const boundaryDisabledFiles = [
  '**/eslint.config.{js,mjs,cjs,ts,mts,cts}',
  '**/tsup.config.{js,mjs,cjs,ts,mts,cts}',
  '**/vite.config.{js,mjs,cjs,ts,mts,cts}',
  '**/vitest*.config.{js,mjs,cjs,ts,mts,cts}',
  // #1944: the isolated MV3 extension prototype is not an Nx project and its
  // fixture intentionally reuses the #1943 local fixture protocol; keep its
  // test-only cross-app imports out of the workspace dependency graph.
  'apps/chrome-extension/**',
  'apps/web/src/vite.config.spec.ts',
];

/**
 * File-scoped allow-list extensions. Everything else is inherited from
 * moduleBoundaryOptions; no override carries an independent constraint list.
 */
export const boundaryAllowOverrides = [
  {
    files: ['packages/schedule-ui/src/test/test-host.ts'],
    allow: ['@memoflow/routine-ui/composables/routineUpcomingCache'],
  },
  {
    files: [
      'packages/data-portability/src/server/infrastructure/prisma-profile-import-message-archive.test.ts',
    ],
    allow: ['@memoflow/ai/server/infrastructure/ai-profile-import'],
  },
];

export function boundaryOptionsWithAllow(extraAllow = []) {
  return {
    ...moduleBoundaryOptions,
    allow: [...moduleBoundaryOptions.allow, ...extraAllow],
  };
}

export function boundaryRule(options = moduleBoundaryOptions) {
  return ['error', options];
}
