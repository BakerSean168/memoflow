import vue from '@vitejs/plugin-vue';
import { mergeConfig } from 'vitest/config';
import { createPackageVitestConfig } from '../../vitest.shared.ts';
import { createUiVueRootAliasEntries } from '../../workspace-resolution.ts';
import path from 'node:path';

export default mergeConfig(
  createPackageVitestConfig({
    projectRoot: import.meta.dirname,
    name: 'setting-ui',
    environment: 'happy-dom',
    aliasEntries: [
      // Test-only seam: the package's specs exercise the real app-vue host
      // binding (`createSettingUiHost`) and the renderer fixtures it owns.
      // Production sources inside packages/setting-ui/src hold zero app-vue
      // imports.
      {
        find: /^@setting-ui-test-host\/(.+)$/,
        replacement: path.resolve(import.meta.dirname, '../app-vue/src/$1'),
      },
      ...createUiVueRootAliasEntries(path.resolve(import.meta.dirname, '../..')),
    ],

    setupFiles: ['../app-vue/src/test/setup.ts', './vitest.setup.ts'],
  }),
  { plugins: [vue()], test: { include: ['src/**/*.{test,spec}.{ts,tsx}'] } },
);
