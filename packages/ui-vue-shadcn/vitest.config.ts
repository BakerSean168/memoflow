import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import { createWorkspaceResolveOptions } from '../../workspace-resolution.ts';

export default defineConfig({
  plugins: [vue()],
  // Workspace packages resolve through their own export map; the
  // `@memoflow/source` condition points every subpath at its source entrypoint.
  ...createWorkspaceResolveOptions(),
  test: {
    environment: 'happy-dom',
    // Vitest 5 defaults `clearMocks` to true; keep the Vitest 4 semantics.
    clearMocks: false,
    include: ['src/**/*.spec.ts'],
  },
});
