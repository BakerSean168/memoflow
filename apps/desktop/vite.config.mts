/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from 'vite';
import path from 'node:path';
import electron from 'vite-plugin-electron/simple';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import {
  electronExternalWorkspacePackages,
  electronJsExternalPackages,
  electronNativeModules,
} from './runtime-external.config.mjs';
import {
  createUiVueRootAliasEntries,
  withWorkspaceSourceCondition,
} from '../../workspace-resolution.ts';
import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

const nativeModules = electronNativeModules;
const workspaceExternal = electronExternalWorkspacePackages;
const electronMainExternalList = [...nativeModules, ...electronJsExternalPackages];

function isElectronMainExternal(id: string): boolean {
  if (electronMainExternalList.includes(id)) return true;
  for (const pkg of workspaceExternal) {
    if (id === pkg) return true;
    if (id.startsWith(pkg + '/')) return true;
  }
  return false;
}

// Workspace packages to exclude from optimizeDeps
const workspacePkgs = [
  '@memoflow/utils',
  '@memoflow/app-vue',
  '@memoflow/goal-ui',
  '@memoflow/notification-ui',
  '@memoflow/setting-ui',
  '@memoflow/task-ui',
  '@memoflow/ui-vue-shadcn',
  '@memoflow/ipc-client',
  '@memoflow/assets',
];

// https://vitejs.dev/config/
const configDir = import.meta.dirname;

export default defineConfig(({ command, mode }) => {
  const isDev = command === 'serve' || mode !== 'production';
  const workspaceRoot = path.resolve(configDir, '../..');
  const env = loadEnv(mode, workspaceRoot, '');
  Object.assign(process.env, env);
  const rendererAliases = [
    ...(isDev ? createUiVueRootAliasEntries(workspaceRoot) : []),
    {
      find: '@main',
      replacement: path.resolve(configDir, './src/main'),
    },
    {
      find: '@preload',
      replacement: path.resolve(configDir, './src/preload'),
    },
    {
      find: '@renderer',
      replacement: path.resolve(configDir, './src/renderer'),
    },
    {
      find: '@',
      replacement: path.resolve(configDir, './src'),
    },
    {
      find: 'crypto',
      replacement: 'crypto-browserify',
    },
    {
      find: 'stream',
      replacement: 'stream-browserify',
    },
    {
      find: 'buffer',
      replacement: 'buffer',
    },
  ];

  return {
    assetsInclude: ['**/*.icns'],
    resolve: {
      // Workspace packages resolve through their own export map; the
      // `@memoflow/source` condition points every subpath at its source entrypoint.
      conditions: withWorkspaceSourceCondition(['import', 'module', 'default']),
      dedupe: ['vue', 'vue-router', 'pinia', 'vue-i18n'],
      alias: rendererAliases,
    },
    define: {
      global: 'globalThis',
    },
    worker: {
      format: 'es',
    },
    base: './',
    build: {
      outDir: 'dist-renderer',
      // Release bundles ship without sourcemaps: the packaged app never consumes them,
      // and map generation is a suspected trigger of the oversized Rolldown allocation (#881).
      sourcemap: false,
      rolldownOptions: {
        input: path.resolve(configDir, 'index.html'),
        external: nativeModules,
      },
    },
    optimizeDeps: {
      exclude: [...nativeModules, ...workspacePkgs],
    },
    server: {
      port: Number(env.VITE_DEV_PORT) || 5173,
      open: false,
      fs: {
        allow: [workspaceRoot],
      },
    },
    test: {
      globals: true,
      include: ['src/**/*.test.ts'],
      environment: 'jsdom',
    },
    plugins: [
      vue(),
      tailwindcss(),
      electron({
        main: {
          entry: path.resolve(configDir, 'src/main/main.ts'),
          vite: {
            resolve: {
              alias: [
                {
                  find: '@main',
                  replacement: path.resolve(configDir, './src/main'),
                },
                {
                  find: '@preload',
                  replacement: path.resolve(configDir, './src/preload'),
                },
                {
                  find: '@renderer',
                  replacement: path.resolve(configDir, './src/renderer'),
                },
              ],
            },
            build: {
              outDir: 'dist-electron',
              // Release bundles ship without sourcemaps (#881).
              sourcemap: false,
              rolldownOptions: {
                external: isElectronMainExternal,
                // Rolldown 1.2.9 panics while tree shaking Mastra's filesystem re-export.
                treeshake: false,
                output: {
                  format: 'cjs',
                  entryFileNames: '[name].cjs',
                  chunkFileNames: '[name].cjs',
                  assetFileNames: '[name].[ext]',
                },
              },
            },
            optimizeDeps: {
              exclude: [...nativeModules, ...workspacePkgs],
            },
          },
        },
        preload: ['preload', 't3-references'].map((name) => ({
          input: { [name]: path.resolve(configDir, 'src/preload', name + '.ts') },
          vite: {
            build: {
              outDir: 'dist-electron',
              // Release bundles ship without sourcemaps (#881).
              sourcemap: false,
              rolldownOptions: {
                external: nativeModules,
                output: {
                  format: 'cjs' as const,
                  entryFileNames: '[name].cjs',
                },
              },
            },
            optimizeDeps: {
              exclude: [...nativeModules, ...workspacePkgs],
            },
          },
        })),
        renderer: process.env.NODE_ENV === 'test' ? undefined : {},
      }),
      nxReadySignal(),
    ],
  };
});
