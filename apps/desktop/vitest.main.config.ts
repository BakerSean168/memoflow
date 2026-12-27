/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';

const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  reportName: 'desktop-main',
  aliasEntries: [{ find: /^electron$/, replacement: './test-support/electron.stub.ts' }],
});

export default defineConfig({
  ...sharedConfig,
  test: {
    ...sharedConfig.test,
    name: 'desktop-main',
    root: resolve(import.meta.dirname, 'src/main'),
    include: [
      'database/**/*.{test,spec}.ts',
      '__tests__/bootstrap.{test,spec}.ts',
      'lifecycle/**/*.{test,spec}.ts',
    ],
    exclude: ['node_modules', 'dist', 'dist-electron', '.git', '.cache'],
  },
});
