import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { createWorkspaceResolveOptions } from '../../../../../workspace-resolution.ts';

const root = import.meta.dirname;
const workspace = path.resolve(root, '../../../../..');
export default defineConfig({
  root,
  plugins: [vue(), tailwindcss()],
  // Workspace packages resolve through their own export map; the
  // `@memoflow/source` condition points every subpath at its source entrypoint.
  ...createWorkspaceResolveOptions(),
  preview: { host: '127.0.0.1', port: 53171, strictPort: true },
  server: { host: '127.0.0.1', port: 53171, strictPort: true },
  build: { outDir: path.join(workspace, 'dist/task-visual-grammar-acceptance'), emptyOutDir: true },
});
