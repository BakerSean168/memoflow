/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createVitestReportConfig } from '../../vitest.shared.ts';
import { domainResolveAtAlias } from '../../vitest.workspace-helpers';
import { createWorkspaceAliasEntries } from '../../workspace-resolution.ts';

export default defineConfig({
  plugins: [domainResolveAtAlias],
  resolve: {
    alias: [
      ...createWorkspaceAliasEntries(path.resolve(import.meta.dirname, '../..')),
      {
        find: /^@\/(.+)/,
        replacement: path.resolve(import.meta.dirname, '../../packages/task/src/$1'),
      },
    ],
  },
  test: {
    // Vitest 5 defaults clearMocks to true; preserve V4 semantics (mock calls accumulate).
    clearMocks: false,
    name: 'api-smoke',
    ...createVitestReportConfig(import.meta.dirname, 'api-smoke'),
    root: import.meta.dirname,
    globals: true,
    environment: 'node',
    include: ['src/__tests__/smoke/**/*.{test,spec}.{js,ts}'],
    exclude: ['node_modules', 'dist', '.git', '.cache'],
    testTimeout: 15000,
  },
});
