// For more info, see https://github.com/storybookjs/eslint-plugin-storybook#configuration-flat-config-format
import storybook from 'eslint-plugin-storybook';

import globals from 'globals';
import tseslint from 'typescript-eslint';
import pluginVue from 'eslint-plugin-vue';
// @ts-ignore
import nxPlugin from '@nx/eslint-plugin';
import {
  boundaryAllowOverrides,
  boundaryDisabledFiles,
  boundaryOptionsWithAllow,
  moduleBoundaryOptions,
} from './tools/quality/nx-boundary-policy.mjs';

/**
 * Transport implementation packages that the tier:ui package family must not
 * import (Issue #1677 Phase 1).
 *
 * The pure error-presentation surface lives in `@memoflow/transport-contracts/result`
 * and the Preload bridge contract in `@memoflow/desktop-contracts`; depending on
 * the transport implementations from UI packages was a pseudo-coupling.
 */
const transportImplementationImportGroups = [
  '@memoflow/http-client',
  '@memoflow/http-client/*',
  '@memoflow/ipc-client',
  '@memoflow/ipc-client/*',
] as const;

/**
 * `layer:infra` package family that the tier:ui packages must never import
 * (Issue #1677 Phase 2c). Environment-agnostic pure helpers (escapeHtml, the
 * pure `ILogger` contract, the runtime-local event bus) now live in
 * `@memoflow/shared-primitives`; Node/Winston infrastructure stays behind its
 * own infra entry points. `http-client`/`ipc-client` are already covered by the
 * Phase 1 transport rule and are repeated here so the ban is one list.
 */
const layerInfraImportGroups = [
  '@memoflow/utils',
  '@memoflow/utils/*',
  '@memoflow/host-runtime',
  '@memoflow/host-runtime/*',
  '@memoflow/agent-gateway',
  '@memoflow/agent-gateway/*',
  '@memoflow/cloud-auth',
  '@memoflow/cloud-auth/*',
  '@memoflow/database',
  '@memoflow/database/*',
  '@memoflow/patterns',
  '@memoflow/patterns/*',
  '@memoflow/scheduler',
  '@memoflow/scheduler/*',
  ...transportImplementationImportGroups,
] as const;

/**
 * The tier:ui package family. The list mirrors the `tier:ui` Nx project tag
 * (account-ui, ai-ui, goal-ui, notification-ui, repository-ui, routine-ui,
 * schedule-ui, setting-ui, task-ui) plus `ui-host-contracts`, the shared UI host
 * port package that carries the same transport-free contract role.
 */
const tierUiPackageSourceGlobs = [
  'packages/account-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/ai-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/goal-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/notification-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/repository-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/routine-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/schedule-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/setting-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/task-ui/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/ui-host-contracts/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
] as const;

/**
 * Server/domain implementation packages (Issue #1677 Phase 2).
 *
 * `tier:server` marks a feature's server tier; `platform:server` marks
 * infrastructure that only the API/Migrator deployables may reach (database).
 * Client shells must consume the `*-contracts` seam instead of either family.
 *
 * The ban is expressed here as a file-level import rule rather than an Nx
 * `notDependOnLibsWithTags` entry: Nx evaluates tag bans over the transitive
 * project graph, so a legitimate `app-vue -> ai-ui -> ai` path (and the
 * test-utils -> database dev edge) would be rejected even though the shell
 * never imports the server package itself.
 */
const serverImplementationSpecifiers = [
  // Server/domain main barrels. Client shells must import the `*-contracts` port
  // instead. These are exact specifiers, so the `./client` seam of the same
  // package stays available to the composition roots (apps/web, apps/desktop,
  // app-react registry) that wire the HTTP/IPC factories.
  '@memoflow/account',
  '@memoflow/ai',
  '@memoflow/data-portability',
  '@memoflow/goal',
  '@memoflow/label',
  '@memoflow/notification',
  '@memoflow/relation',
  '@memoflow/repository',
  '@memoflow/routine',
  '@memoflow/schedule',
  '@memoflow/schedule-orchestration',
  '@memoflow/setting',
  '@memoflow/task',
  // platform:server infrastructure has no client seam at all.
  '@memoflow/database',
] as const;

/**
 * Client shell source roots that must stay free of server implementation
 * packages: the shared Vue/React app shells and the Web deployable.
 */
const clientShellSourceGlobs = [
  'packages/app-vue/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
  'packages/app-react/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
  'apps/web/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
] as const;

const utilsRootImportRestriction = {
  paths: [
    {
      name: '@memoflow/utils',
      message:
        'Import from a specific subpath instead: @memoflow/utils/logger, @memoflow/utils/domain, @memoflow/utils/errors, @memoflow/utils/shared, @memoflow/utils/result, @memoflow/utils/frontend, @memoflow/utils/validation, @memoflow/utils/lifecycle.',
    },
    {
      name: 'date-fns',
      message:
        'ADR-037/TIME-1206: import time from @memoflow/time. Production date-fns is confined to packages/time/src/engine/**; legacy exemptions are retired.',
    },
  ],
  patterns: [
    {
      group: ['date-fns/*', 'date-fns/fp', 'date-fns/locale', 'date-fns/locale/*'],
      message: 'ADR-037: date-fns subpaths are engine-only. Use @memoflow/time.',
    },
  ],
} as const;

export default tseslint.config(
  [
    {
      ignores: [
        '**/dist/**',
        'apps/mobile-capacitor/selftest-dist/**',
        'apps/mobile-capacitor/android/app/src/main/assets/public/**',
        '**/build/**',
        '**/node_modules/**',
        '**/coverage/**',
        '**/.nx/**',
        '**/test-results/**',
        '**/playwright-report/**',
        '**/playwright-*-report/**',
        '**/dist-renderer/**',
        '**/dist-electron/**',
        '**/src/generated/prisma/**',
        '**/*.min.js',
        '**/*.d.ts',
      ],
    },
    {
      files: ['**/*.{js,mjs,cjs,ts,mts,cts,vue}'],
      languageOptions: { globals: { ...globals.browser, ...globals.node } },
    },

    tseslint.configs.recommended,
    pluginVue.configs['flat/essential'],
    {
      files: ['**/*.vue'],
      languageOptions: { parserOptions: { parser: tseslint.parser } },
      rules: {
        'vue/multi-word-component-names': 'off',
      },
    },
    // ============ Subpath Import Preference + ADR-037 date-fns ban ============
    {
      files: [
        'apps/**/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
        'packages/**/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
        'tools/**/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
      ],
      ignores: [
        // TIME-1206: the engine is the only production date-fns import boundary.
        'packages/time/src/engine/**',
      ],
      rules: {
        'no-restricted-imports': ['error', utilsRootImportRestriction],
      },
    },
    {
      files: [
        'apps/**/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
        'packages/**/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
      ],
      ignores: [
        '**/__tests__/**',
        '**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/e2e/**',
        '**/src/test/**',
        '**/src/testing/**',
        'packages/test-utils/**',
        'packages/time/src/engine/**',
      ],
      rules: {
        // Must re-include date-fns ban: flat config replaces no-restricted-imports wholesale.
        'no-restricted-imports': [
          'error',
          {
            paths: [
              {
                name: 'date-fns',
                message:
                  'ADR-037/TIME-1206: import time from @memoflow/time. Production date-fns is confined to packages/time/src/engine/**; legacy exemptions are retired.',
              },
            ],
            patterns: [
              {
                group: ['@memoflow/test-utils', '@memoflow/test-utils/*'],
                message: 'Production code must not import test-only utilities.',
              },
              {
                group: ['date-fns/*', 'date-fns/fp', 'date-fns/locale', 'date-fns/locale/*'],
                message: 'ADR-037: date-fns subpaths are engine-only. Use @memoflow/time.',
              },
            ],
          },
        ],
      },
    },
    {
      // Issue #1677 Phase 1: the tier:ui package family must not depend on the
      // transport implementation packages. The pure error-presentation surface
      // lives in `@memoflow/transport-contracts/result` and the Preload bridge
      // contract in `@memoflow/desktop-contracts`.
      files: [...tierUiPackageSourceGlobs],
      ignores: [
        '**/__tests__/**',
        '**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/e2e/**',
        '**/src/test/**',
        '**/src/testing/**',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [
              {
                name: 'date-fns',
                message:
                  'ADR-037/TIME-1206: import time from @memoflow/time. Production date-fns is confined to packages/time/src/engine/**; legacy exemptions are retired.',
              },
            ],
            patterns: [
              {
                group: ['@memoflow/test-utils', '@memoflow/test-utils/*'],
                message: 'Production code must not import test-only utilities.',
              },
              {
                group: ['date-fns/*', 'date-fns/fp', 'date-fns/locale', 'date-fns/locale/*'],
                message: 'ADR-037: date-fns subpaths are engine-only. Use @memoflow/time.',
              },
              {
                group: [...layerInfraImportGroups],
                message:
                  'Issue #1677 Phase 1/2c: tier:ui packages must not import layer:infra packages. Use @memoflow/shared-primitives for pure helpers (escapeHtml, ILogger, eventBus), @memoflow/transport-contracts/result for error presentation and @memoflow/desktop-contracts for the Preload bridge contract.',
              },
            ],
          },
        ],
      },
    },
    {
      // Issue #1677 Phase 2: client shells consume `*-contracts` seams, never the
      // server/domain or platform:server implementation packages. This is the
      // direct-import counterpart to the tier:ui transport ban above and keeps
      // the Nx project graph free of shell -> server production edges.
      files: [...clientShellSourceGlobs],
      ignores: [
        '**/__tests__/**',
        '**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/e2e/**',
        '**/src/test/**',
        '**/src/testing/**',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [
              {
                name: 'date-fns',
                message:
                  'ADR-037/TIME-1206: import time from @memoflow/time. Production date-fns is confined to packages/time/src/engine/**; legacy exemptions are retired.',
              },
              ...serverImplementationSpecifiers.map((name) => ({
                name,
                message:
                  'Issue #1677 Phase 2: client shells must not import server/domain or platform:server packages. Import the corresponding *-contracts port instead (label-contracts, relation-contracts, data-portability-contracts, cloud-auth-contracts, ...).',
              })),
            ],
            patterns: [
              {
                group: ['@memoflow/test-utils', '@memoflow/test-utils/*'],
                message: 'Production code must not import test-only utilities.',
              },
              {
                group: ['date-fns/*', 'date-fns/fp', 'date-fns/locale', 'date-fns/locale/*'],
                message: 'ADR-037: date-fns subpaths are engine-only. Use @memoflow/time.',
              },
              {
                group: ['@memoflow/database/*'],
                message:
                  'Issue #1677 Phase 2: client shells must not import platform:server infrastructure. Use the appropriate *-contracts seam instead.',
              },
            ],
          },
        ],
      },
    },
    {
      rules: {
        '@typescript-eslint/no-explicit-any': 'warn',
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
        '@typescript-eslint/no-require-imports': 'off',
        '@typescript-eslint/no-unsafe-function-type': 'off',
        // 临时禁用这些规则，后续逐步修复
        '@typescript-eslint/ban-ts-comment': 'off',
        '@typescript-eslint/no-namespace': 'off',
        '@typescript-eslint/no-this-alias': 'off',
        '@typescript-eslint/no-empty-object-type': 'off',
        'vue/no-side-effects-in-computed-properties': 'warn',
        'vue/valid-v-slot': 'warn',
        'vue/no-v-text-v-html-on-component': 'warn',
        'vue/no-use-v-if-with-v-for': 'warn',
        'vue/no-unused-vars': ['warn', { ignorePattern: '^_' }],
      },
    },

    // ============ ADR-037 P9: ban L5 private formatDate* + product toLocale* ============
    {
      files: [
        'packages/app-vue/src/layouts/**/*.{ts,tsx,vue}',
        'packages/ai-ui/src/**/*.{ts,tsx,vue}',
        'packages/app-react/src/**/*.{ts,tsx}',
      ],
      ignores: [
        '**/__tests__/**',
        '**/*.{test,spec}.{ts,tsx}',
        '**/*.stories.*',
        '**/surface.spec.ts',
        // L4 presentation allowlist (business sentences / duration dictionaries)
        'packages/app-vue/src/shared/utils/format-schedule-duration-minutes.ts',
        'packages/goal-ui/src/utils/goal-timeline.ts',
        // Session bootstrap may createTimeFacade
        'packages/app-vue/src/shared/utils/product-time.ts',
        'packages/app-react/src/utils/product-time.ts',
      ],
      rules: {
        'no-restricted-syntax': [
          'error',
          {
            selector:
              'FunctionDeclaration[id.name=/^(formatDate|formatTime|formatDateTime|formatTimestamp)$/]',
            message:
              'ADR-037 P9: no L5 formatDate|formatTime|formatDateTime|formatTimestamp — use getProductTime()/product-time helpers.',
          },
          {
            selector:
              'VariableDeclarator[id.name=/^(formatDate|formatTime|formatDateTime|formatTimestamp)$/]',
            message: 'ADR-037 P9: no L5 formatDate* bindings — use product-time / @memoflow/time.',
          },
          {
            selector: "CallExpression[callee.property.name='toLocaleDateString']",
            message: 'ADR-037 P9: product toLocaleDateString banned — use @memoflow/time format.*',
          },
          {
            selector: "CallExpression[callee.property.name='toLocaleTimeString']",
            message: 'ADR-037 P9: product toLocaleTimeString banned — use @memoflow/time format.*',
          },
          {
            selector: "CallExpression[callee.property.name='toLocaleString']",
            message: 'ADR-037 P9: product toLocaleString banned — use @memoflow/time format.*',
          },
        ],
      },
    },
    // ============ Module Boundary Enforcement ============
    // Dependency direction: shared ← infra ← domain ← ui
    {
      plugins: { '@nx': nxPlugin },
      rules: {
        '@nx/enforce-module-boundaries': ['error', moduleBoundaryOptions],
      },
    },
    {
      files: boundaryDisabledFiles,
      plugins: { '@nx': nxPlugin },
      rules: {
        '@nx/enforce-module-boundaries': 'off',
      },
    },
    // File-scoped relaxations are derived from the single-source policy module.
    ...boundaryAllowOverrides.map(({ files, allow }) => ({
      files,
      rules: {
        '@nx/enforce-module-boundaries': ['error', boundaryOptionsWithAllow(allow)],
      },
    })),
    {
      // Test files still inherit @nx/enforce-module-boundaries.
      // Only @memoflow/test-utils is allowlisted by moduleBoundaryOptions, and
      // production files are explicitly blocked from importing it above.
      files: [
        '**/__tests__/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/e2e/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        '**/src/test/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx,vue}',
        'packages/test-utils/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      ],
      plugins: { '@nx': nxPlugin },
      rules: {},
    },

    {
      files: [
        'packages/repository/src/application-server/__tests__/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        'packages/repository/src/application-server/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: ['../../infrastructure-server/**', '../../api/**'],
                message:
                  'Repository application tests must use ../../testing seams instead of private infrastructure or api paths.',
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        'packages/ai/src/application-server/__tests__/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
        'packages/ai/src/application-server/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: ['**/infrastructure-server/**', '**/api/**'],
                message:
                  'AI application tests must use src/testing seams instead of private infrastructure or api paths.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['apps/api/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/setting/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/patterns/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/notification/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/account/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/authentication/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/ai/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/repository/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/routine/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/schedule/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/task/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
    {
      files: ['packages/goal/src/**/*.ts'],
      ignores: ['**/__tests__/**', '**/test/**', '**/*.spec.ts', '**/*.test.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
      },
    },
  ],
  storybook.configs['flat/recommended'],
);
