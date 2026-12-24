import path from 'node:path';
import { defineConfig, mergeConfig } from 'vite';
import schedule from '../schedule/presentation-authority/vite.config.ts';
import { createWorkspaceAliasEntries } from '../../../../workspace-resolution.ts';
const workspace = path.resolve(import.meta.dirname, '../../../..');
export default defineConfig(({ mode }) =>
  mergeConfig(schedule, {
    base: mode === 'desktop' ? '/desktop/' : '/',
    root: import.meta.dirname,
    resolve: {
      alias: [
        ...createWorkspaceAliasEntries(workspace),
        {
          find: /^(?:\.\.\/)+(?:apps\/web\/)?src\/styles\/index\.css$/,
          replacement: path.join(
            workspace,
            mode === 'desktop'
              ? 'apps/desktop/src/renderer/styles/index.css'
              : 'apps/web/src/styles/index.css',
          ),
        },
      ],
    },
    preview: { port: 53191 },
    server: { port: 53191 },
    build: {
      outDir: path.join(workspace, 'dist/visual-regression', mode === 'desktop' ? 'desktop' : ''),
      emptyOutDir: true,
    },
  }),
);
