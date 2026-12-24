/* eslint-disable @nx/enforce-module-boundaries -- Storybook config imports workspace helpers and packages */
import type { StorybookConfig } from '@storybook/vue3-vite';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import {
  createUiVueRootAliasEntries,
  workspaceClientConditions,
  workspaceServerConditions,
} from '../../../workspace-resolution.ts';

const workspace = path.resolve(import.meta.dirname, '../../..');

// Storybook UI exposes the full catalog. The Vitest browser project owns only
// the four audited interaction suites (17 stories); loading every draft story
// in a test browser also loads unverified deep application imports.
const browserTestStories = [
  '../../../apps/web/src/auth/WebAuthView.stories.ts',
  '../../../packages/goal-ui/src/components/dialogs/GoalDialog.stories.ts',
  '../../../packages/task-ui/src/components/TaskPlanForm/TaskPlanForm.stories.ts',
  '../../../packages/app-vue/src/shared/components/__stories__/BrowserInteraction.stories.ts',
];
const config: StorybookConfig = {
  stories: process.env.VITEST
    ? browserTestStories
    : [
        '../../../packages/ui-vue-shadcn/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/app-vue/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/notification-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/account-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/setting-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/task-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/goal-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/ai-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/repository-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/routine-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../packages/schedule-ui/src/**/*.stories.@(js|jsx|ts|tsx|vue)',
        '../../../apps/web/src/auth/*.stories.ts',
      ],
  addons: ['@storybook/addon-docs', '@storybook/addon-vitest'],
  framework: { name: '@storybook/vue3-vite', options: {} },
  async viteFinal(config) {
    const aliases = config.resolve?.alias ?? [];
    // Storybook mounts the real workspace packages from source. Every
    // `@memoflow/*` specifier resolves through the package export map, so only
    // the local test-host seams stay explicit aliases.
    const localAliases = [
      ...createUiVueRootAliasEntries(workspace),
      { find: '@goal-ui-test-host', replacement: path.resolve(workspace, 'packages/app-vue/src') },
      { find: '@task-ui-test-host', replacement: path.resolve(workspace, 'packages/app-vue/src') },
      {
        find: '@notification-ui-test-host',
        replacement: path.resolve(workspace, 'packages/app-vue/src'),
      },
      {
        find: '@repository-ui-test-host',
        replacement: path.resolve(workspace, 'packages/app-vue/src'),
      },
    ];
    return {
      ...config,
      plugins: [vue(), ...(config.plugins ?? []), tailwindcss()],
      resolve: {
        ...config.resolve,
        conditions: workspaceClientConditions,
        alias: [
          ...localAliases,
          ...(Array.isArray(aliases)
            ? aliases
            : Object.entries(aliases).map(([find, replacement]) => ({ find, replacement }))),
        ],
      },
      ssr: {
        ...config.ssr,
        resolve: {
          ...config.ssr?.resolve,
          conditions: workspaceServerConditions,
        },
      },
      build: { ...config.build, chunkSizeWarningLimit: 1500 },
    };
  },
};
export default config;
