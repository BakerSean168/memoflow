/// <reference types="vitest" />
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';
import { createUiVueSourceAliasEntries } from '../../vite.workspace-aliases.ts';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  environment: 'happy-dom',
  aliasEntries: createUiVueSourceAliasEntries(workspaceRoot),
  aliases: {
    '@memoflow/app-vue': '../../packages/app-vue/src/index.ts',
    '@memoflow/account-ui': '../../packages/account-ui/src/index.ts',
    '@memoflow/app-vue/web-core': '../../packages/app-vue/src/web-core.ts',
    '@memoflow/app-vue/web-shell-core': '../../packages/app-vue/src/web-shell-core.ts',
    '@memoflow/app-vue/web-overlays': '../../packages/app-vue/src/web-overlays.ts',
    '@memoflow/app-vue/web-bootstrap': '../../packages/app-vue/src/web-bootstrap.ts',
    '@memoflow/cloud-auth-contracts': '../../packages/cloud-auth-contracts/src/index.ts',
    '@memoflow/agent-gateway/server': '../../packages/agent-gateway/src/server/index.ts',
    '@memoflow/agent-gateway': '../../packages/agent-gateway/src/index.ts',
    '@memoflow/cloud-auth': '../../packages/cloud-auth/src/index.ts',
    '@memoflow/app-vue/web-i18n': '../../packages/app-vue/src/web-i18n.ts',
    '@memoflow/account-client': '../../packages/account-client/src/index.ts',
    '@memoflow/schedule-client': '../../packages/schedule-client/src/index.ts',
    '@memoflow/notification-client': '../../packages/notification-client/src/index.ts',
    '@memoflow/setting-client': '../../packages/setting-client/src/index.ts',
    '@memoflow/ipc-client': '../../packages/ipc-client/src/index.ts',
    '@memoflow/routine-client': '../../packages/routine-client/src/index.ts',
    '@memoflow/ai-client': '../../packages/ai-client/src/index.ts',
    '@memoflow/goal-client': '../../packages/goal-client/src/index.ts',
    '@memoflow/notification-ui/host': '../../packages/notification-ui/src/notification-ui-host.ts',
    '@memoflow/notification-ui': '../../packages/notification-ui/src/index.ts',
    '@memoflow/setting-ui/host': '../../packages/setting-ui/src/setting-ui-host.ts',
    '@memoflow/setting-ui/sections': '../../packages/setting-ui/src/sections.ts',
    '@memoflow/setting-ui': '../../packages/setting-ui/src/index.ts',
    '@memoflow/repository/client': '../../packages/repository/src/client/index.ts',
    '@memoflow/task-ui/host': '../../packages/task-ui/src/task-ui-host.ts',
    '@memoflow/task-ui': '../../packages/task-ui/src/index.ts',
    '@memoflow/task-client': '../../packages/task-client/src/index.ts',
    '@memoflow/repository-client': '../../packages/repository-client/src/index.ts',
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}) as any;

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
    name: 'web',
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['./src/test/setup.ts'],
    execArgv: [
      // Node >= 22 exposes a globalThis.localStorage that is unusable without
      // --localstorage-file and emits a per-worker ExperimentalWarning whenever
      // the happy-dom environment touches it. The shared setup installs a
      // functional Storage; this flag silences that noise.
      '--disable-warning=ExperimentalWarning',
    ],
    include: ['src/**/__tests__/**/*.test.ts', 'src/**/*.spec.ts'],
    exclude: ['node_modules', 'dist', '.git', '.cache'],
    passWithNoTests: false,
    css: {
      modules: {
        classNameStrategy: 'non-scoped',
      },
    },
    server: {
      deps: {
        inline: [],
      },
    },
  },
});
