/// <reference types="vitest" />
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';
import { createUiVueRootAliasEntries } from '../../workspace-resolution.ts';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  environment: 'happy-dom',
  aliasEntries: createUiVueRootAliasEntries(workspaceRoot),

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
