import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';
import { createUiVueRootAliasEntries } from '../../workspace-resolution.ts';

const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  // The desktop app pulls in Electron-facing modules and workspace aliases
  // that behave more predictably under the Node test environment.
  environment: 'node',
  aliasEntries: [
    { find: /^electron$/, replacement: './test-support/electron.stub.ts' },
    // Test-only seam: renderer specs mount the shared settings section with the
    // same production i18n catalogue the real shell loads.
    {
      find: /^@setting-ui-test-host\/locales\/production-messages$/,
      replacement: path.resolve(
        import.meta.dirname,
        '../../packages/app-vue/src/locales/production-messages.ts',
      ),
    },
    ...createUiVueRootAliasEntries(path.resolve(import.meta.dirname, '../..')),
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
    // Match the repository-wide package default (createPackageVitestConfig).
    // The desktop suites build real SQLite/PowerSync fixtures per test and
    // run far slower on a loaded Windows CI runner than on a developer
    // machine, where Vitest's 5 second default expired mid-suite.
    testTimeout: 10000,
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
