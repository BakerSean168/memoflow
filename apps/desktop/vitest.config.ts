import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';
import {
  createAppVueSourceAliasEntries,
  createWorkspaceSourceAliasEntries,
  createUiVueSourceAliasEntries,
  createGoalUiAliasEntries,
  createTaskUiAliasEntries,
} from '../../vite.workspace-aliases.ts';

// Desktop renderer tests import many workspace packages through their source
// entrypoints so Electron-specific adapters stay aligned with local edits.
const desktopTestWorkspaceEntries = [
  ['@memoflow/plugin-contracts', 'packages/plugin-contracts/src/index.ts'],
  ['@memoflow/account-client', 'packages/account-client/src/index.ts'],
  ['@memoflow/account/electron', 'packages/account/src/electron/index.ts'],
  ['@memoflow/goal-client', 'packages/goal-client/src/index.ts'],
  ['@memoflow/notification-ui/host', 'packages/notification-ui/src/notification-ui-host.ts'],
  ['@memoflow/notification-ui', 'packages/notification-ui/src/index.ts'],
  ['@memoflow/setting-ui/host', 'packages/setting-ui/src/setting-ui-host.ts'],
  ['@memoflow/setting-ui/sections', 'packages/setting-ui/src/sections.ts'],
  ['@memoflow/setting-ui', 'packages/setting-ui/src/index.ts'],
  ['@memoflow/goal/electron', 'packages/goal/src/electron/index.ts'],
  ['@memoflow/goal/schedule-execution', 'packages/goal/src/schedule-execution/index.ts'],
  ['@memoflow/goal/schedule-projection', 'packages/goal/src/schedule-projection/index.ts'],
  ['@memoflow/task-client', 'packages/task-client/src/index.ts'],
  ['@memoflow/task/electron', 'packages/task/src/electron/index.ts'],
  ['@memoflow/task/schedule-execution', 'packages/task/src/schedule-execution/index.ts'],
  ['@memoflow/task/schedule-projection', 'packages/task/src/schedule-projection/index.ts'],
  ['@memoflow/schedule-client', 'packages/schedule-client/src/index.ts'],
  ['@memoflow/schedule/electron', 'packages/schedule/src/electron/index.ts'],
  ['@memoflow/routine/routine-runtime', 'packages/routine/src/routine-runtime/index.ts'],
  ['@memoflow/repository-client', 'packages/repository-client/src/index.ts'],
  ['@memoflow/repository/electron', 'packages/repository/src/electron/index.ts'],
  ['@memoflow/notification-client', 'packages/notification-client/src/index.ts'],
  ['@memoflow/routine-client', 'packages/routine-client/src/index.ts'],
  ['@memoflow/notification/electron', 'packages/notification/src/electron/index.ts'],
  ['@memoflow/setting-client', 'packages/setting-client/src/index.ts'],
  ['@memoflow/setting/electron', 'packages/setting/src/electron/index.ts'],
  ['@memoflow/data-portability/client', 'packages/data-portability/src/client/index.ts'],
  ['@memoflow/data-portability/electron', 'packages/data-portability/src/electron/index.ts'],
  // Resolve native-agent subpaths before the package entrypoint alias.
  ['@memoflow/ai-client/local-agent', 'packages/ai-client/src/local-agent.ts'],
  ['@memoflow/ai-client/agent-instance', 'packages/ai-client/src/agent-instance.ts'],
  ['@memoflow/ai-client/runtime-assistant', 'packages/ai-client/src/runtime-assistant.ts'],
  ['@memoflow/ai-client', 'packages/ai-client/src/index.ts'],
  ['@memoflow/ai/electron', 'packages/ai/src/electron/index.ts'],
  ['@memoflow/ipc-client', 'packages/ipc-client/src/index.ts'],
  ['@memoflow/powersync-schema', 'packages/powersync-schema/src/index.ts'],
  ['@memoflow/cloud-auth-contracts', 'packages/cloud-auth-contracts/src/index.ts'],
  ['@memoflow/agent-gateway/server', 'packages/agent-gateway/src/server/index.ts'],
  ['@memoflow/agent-gateway', 'packages/agent-gateway/src/index.ts'],
  ['@memoflow/cloud-auth', 'packages/cloud-auth/src/index.ts'],
] as const;
const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  // The desktop app pulls in Electron-facing modules and workspace aliases
  // that behave more predictably under the Node test environment.
  environment: 'node',
  aliasEntries: [
    { find: /^electron$/, replacement: './test-support/electron.stub.ts' },
    // Shared package-contract fixtures stay outside the published dist build.
    {
      find: '@memoflow/plugin-contracts/fixtures/plugin-packages',
      replacement: path.resolve(
        import.meta.dirname,
        '../../packages/plugin-contracts/fixtures/plugin-packages.ts',
      ),
    },
    // Test-only seam: renderer specs mount the shared settings section with the
    // same production i18n catalogue the real shell loads.
    {
      find: /^@setting-ui-test-host\/locales\/production-messages$/,
      replacement: path.resolve(
        import.meta.dirname,
        '../../packages/app-vue/src/locales/production-messages.ts',
      ),
    },
    ...createAppVueSourceAliasEntries(import.meta.dirname + '/../..'),
    ...createGoalUiAliasEntries(import.meta.dirname + '/../..'),
    ...createTaskUiAliasEntries(import.meta.dirname + '/../..'),
    ...createUiVueSourceAliasEntries(import.meta.dirname + '/../..'),
    ...createWorkspaceSourceAliasEntries(
      import.meta.dirname + '/../..',
      desktopTestWorkspaceEntries,
    ),
  ],
}) as Record<string, unknown>;

export default defineConfig({
  ...sharedConfig,
  root: import.meta.dirname,
  plugins: [
    vue({
      template: {
        transformAssetUrls: {
          base: null,
          includeAbsolute: false,
        },
      },
    }),
  ],
  test: {
    ...(sharedConfig.test ?? {}),
    name: 'desktop',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    // Boundary files have one primary owner and are run by the boundary target.
    exclude: [
      'src/main/ipc/**/*.{test,spec}.{ts,tsx}',
      'src/main/**/*-ipc.{test,spec}.{ts,tsx}',
      'src/main/**/*ipc*.{test,spec}.{ts,tsx}',
      'src/main/database/**/*.{test,spec}.{ts,tsx}',
      'src/main/__tests__/bootstrap.{test,spec}.{ts,tsx}',
      'src/main/lifecycle/**/*.{test,spec}.{ts,tsx}',
    ],
    environment: 'node',
  },
});
