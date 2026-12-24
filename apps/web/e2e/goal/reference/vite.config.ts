import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { createWorkspaceAliasEntries } from '../../../../../workspace-resolution.ts';

const root = import.meta.dirname;
const workspace = path.resolve(root, '../../../../..');
export default defineConfig({
  root,
  plugins: [vue(), tailwindcss()],
  // Harness-only source access; production package exports stay unchanged.
  resolve: {
    alias: createWorkspaceAliasEntries(workspace),
  },
  preview: { host: '127.0.0.1', port: 53161, strictPort: true },
  server: { host: '127.0.0.1', port: 53161, strictPort: true },
  build: { outDir: path.join(workspace, 'dist/goal-reference-acceptance'), emptyOutDir: true },
});
