import path from 'node:path';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import { createWorkspaceAliasEntries } from '../../workspace-resolution.ts';

export default defineConfig({
  plugins: [vue()],
  // Workspace packages resolve through their own export map.
  resolve: {
    alias: createWorkspaceAliasEntries(path.resolve(import.meta.dirname, '../..')),
  },
  test: {
    environment: 'happy-dom',
    // Vitest 5 defaults `clearMocks` to true; keep the Vitest 4 semantics.
    clearMocks: false,
    include: ['src/**/*.spec.ts'],
  },
});
