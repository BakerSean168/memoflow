import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import { createSharedConfig } from '../../vitest.shared.ts';

const sharedConfig = createSharedConfig({
  projectRoot: import.meta.dirname,
  reportName: 'desktop-ipc',
});

export default defineConfig({
  ...sharedConfig,
  test: {
    ...sharedConfig.test,
    name: 'desktop-ipc',
    // Keep IPC tests rooted under src/main so they exercise handler registration
    // without pulling renderer-only setup into the suite.
    root: resolve(import.meta.dirname, 'src/main'),
    include: [
      'ipc/**/*.{test,spec}.ts',
      '*-ipc.{test,spec}.ts',
      '**/*-ipc.{test,spec}.ts',
      'desktop-shared-ipc*.{test,spec}.ts',
      'utils/ipc-cache*.{test,spec}.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Centralized setup owns the Electron mock surface for all IPC specs.
    setupFiles: ['./ipc/__tests__/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      // Coverage stays focused on IPC handlers; test doubles live alongside them.
      include: ['ipc/**/*.ts'],
      exclude: ['ipc/__tests__/**', 'ipc/index.ts'],
    },
    testTimeout: 10000,
  },
});
