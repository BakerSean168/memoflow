/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { createVitestReportConfig } from '../../vitest.shared.ts';
import {
  domainResolveAtAlias,
  taskDeepImportResolver,
  taskResolveAliases,
} from '../../vitest.workspace-helpers';

export default defineConfig({
  plugins: [taskDeepImportResolver, domainResolveAtAlias],
  resolve: {
    alias: [
      {
        find: /^@\/(.+)/,
        replacement: path.resolve(import.meta.dirname, '../../packages/task/src/$1'),
      },
      {
        find: /^@memoflow\/ai\/testing$/,
        replacement: path.resolve(import.meta.dirname, '../../packages/ai/src/testing/index.ts'),
      },
      ...taskResolveAliases,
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
