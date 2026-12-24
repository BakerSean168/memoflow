/// <reference types="vitest" />
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import {
  createPackageRootAliasEntries,
  domainResolveAtAlias,
} from '../../vitest.workspace-helpers';
import { createWorkspaceAliasEntries } from '../../workspace-resolution.ts';
import { createVitestReportConfig } from '../../vitest.shared.ts';
import { createIntegrationTestEnv } from '../test-utils/src/setup/database';

export default defineConfig({
  plugins: [domainResolveAtAlias],
  resolve: {
    alias: [
      ...createWorkspaceAliasEntries(path.resolve(import.meta.dirname, '../..')),
      ...createPackageRootAliasEntries(import.meta.dirname),
    ],
  },
  test: {
    // Vitest 5 defaults clearMocks to true; preserve V4 semantics (mock calls accumulate).
    clearMocks: false,
    name: 'repository-integration',
    ...createVitestReportConfig(import.meta.dirname, 'repository-integration'),
    root: import.meta.dirname,
    globals: true,
    environment: 'node',
    env: createIntegrationTestEnv(),
    globalSetup: [
      path.resolve(import.meta.dirname, '../test-utils/src/setup/integration-global-setup.ts'),
    ],
    include: ['src/**/*.integration.test.ts', 'src/**/*.integration.spec.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
