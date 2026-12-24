import vue from '@vitejs/plugin-vue';
import { mergeConfig } from 'vitest/config';
import { createPackageVitestConfig } from '../../vitest.shared.ts';
import { createUiVueRootAliasEntries } from '../../workspace-resolution.ts';
import path from 'node:path';

export default mergeConfig(
  createPackageVitestConfig({
    projectRoot: import.meta.dirname,
    name: 'account-ui',
    environment: 'happy-dom',
    aliasEntries: [
      // Test-only seam: the package's specs exercise the real app-vue host binding
      // (`installAccountUiHost`) and the renderer platform fixtures it owns.
      // Production sources inside packages/account-ui/src hold zero app-vue imports.
      {
        find: /^@account-ui-test-host\/(.+)$/,
        replacement: path.resolve(import.meta.dirname, '../app-vue/src/$1'),
      },
      ...createUiVueRootAliasEntries(path.resolve(import.meta.dirname, '../..')),
    ],

    setupFiles: ['../app-vue/src/test/setup.ts', './vitest.setup.ts'],
  }),
  { plugins: [vue()], test: { include: ['src/**/*.{test,spec}.{ts,tsx}'] } },
);
