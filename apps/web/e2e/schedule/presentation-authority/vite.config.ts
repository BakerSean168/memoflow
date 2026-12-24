import path from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { createWorkspaceAliasEntries } from '../../../../../workspace-resolution.ts';

const root = import.meta.dirname;
const workspace = path.resolve(root, '../../../../..');
const capsuleCalendarFixture = path.resolve(root, 'useCalendarView.fixture.ts');
// The plugin runs before Vite's own resolver, so it still observes the bare
// `@memoflow/schedule-ui` specifier and the resolved source paths.
const scheduleUiSource = path.resolve(workspace, 'packages/schedule-ui/src');
const scheduleUiSpecifiers = new Set([
  '@memoflow/schedule-ui',
  scheduleUiSource,
  path.join(scheduleUiSource, 'index.ts'),
]);

export default defineConfig({
  root,
  plugins: [
    {
      name: 'schedule-capsule-calendar-fixture',
      enforce: 'pre',
      resolveId(source, importer) {
        if (
          importer?.includes(
            '/packages/app-vue/src/layouts/shell/previews/ScheduleCapsulePreview.vue',
          ) &&
          scheduleUiSpecifiers.has(source)
        ) {
          return capsuleCalendarFixture;
        }
        if (
          importer?.includes('/packages/schedule-ui/src/views/ScheduleCalendarView.vue') &&
          source.endsWith('composables/useCalendarView')
        ) {
          return path.resolve(root, 'plannerCalendar.fixture.ts');
        }
        return null;
      },
    },
    vue(),
    tailwindcss(),
  ],
  resolve: {
    alias: createWorkspaceAliasEntries(workspace),
  },
  preview: { host: '127.0.0.1', port: 53181, strictPort: true },
  server: { host: '127.0.0.1', port: 53181, strictPort: true },
  build: {
    outDir: path.join(workspace, 'dist/schedule-presentation-authority-acceptance'),
    emptyOutDir: true,
  },
});
