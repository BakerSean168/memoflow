/// <reference types="vitest" />
import { defineConfig, type HotUpdateOptions, type Plugin, type ProxyOptions } from 'vite';
import { loadClientEnv } from '../../tools/runtime/vite-env.ts';
import { localFixturePlugin } from './local-fixture.ts';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { existsSync, mkdirSync, readFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';
import {
  createUiVueRootAliasEntries,
  createWorkspaceAliasEntries,
} from '../../workspace-resolution.ts';

/**
 * `@tailwindcss/vite` 4.3.x expects the classic Vite dev-server `server` object in
 * its `hotUpdate` hook. Bundled dev intentionally invokes that hook with a
 * smaller context, so the upstream hook currently throws before Vite can apply
 * its own bundled HMR update. Skip only that classic-server invalidation helper
 * in bundled dev; Tailwind's transform hook still participates in each bundled
 * regeneration. Remove this adapter once the upstream plugin supports bundled
 * dev natively.
 */
function createTailwindPlugins(useBundledDev: boolean): Plugin[] {
  const plugins = tailwindcss();
  if (!useBundledDev) return plugins;

  return plugins.map((plugin) => {
    if (
      plugin.name !== '@tailwindcss/vite:generate:serve' ||
      typeof plugin.hotUpdate !== 'function'
    ) {
      return plugin;
    }

    const upstreamHotUpdate = plugin.hotUpdate;
    return {
      ...plugin,
      hotUpdate(options) {
        if (!(options as Partial<HotUpdateOptions>).server) return;
        return upstreamHotUpdate.call(this, options);
      },
    };
  });
}

/**
 * Vite Configuration for Web App
 *
 * ────────────────────────────────────────────────────────────────
 * Tailwind CSS 4 Configuration
 * ────────────────────────────────────────────────────────────────
 *
 * Tailwind 4 is CSS-first and no longer requires a config file.
 * All theme definitions are in: packages/ui-core/src/styles/theme.css
 *
 * The @tailwindcss/vite plugin:
 * - Processes @tailwindcss directives at build time
 * - Applies @theme definitions from theme.css
 * - Scans @source directories for CSS class discovery
 *
 * No tailwind.config.js needed — all configuration is CSS-based.
 */

const configDir = import.meta.dirname;

export default defineConfig(({ mode, command }) => {
  // Load env files from workspace root (centralized .env files)
  const workspaceRoot = path.resolve(configDir, '../..');
  const env = loadClientEnv(mode, workspaceRoot);

  // Dev mode: serve command or non-production mode
  const localFixture = command === 'serve' && mode === 'local-fixture';
  const isDev = command === 'serve' || mode !== 'production';
  // Vite's bundled dev mode keeps HMR while collapsing the browser-facing native-ESM
  // request graph. MemoFlow enables it for the persistent GCP host-dev lane, where the
  // browser normally reaches Vite through SSH/Tailscale and RTT magnifies module
  // waterfalls. Playwright keeps the classic unbundled server for deterministic CI.
  const useBundledDev =
    command === 'serve' &&
    mode === 'development' &&
    env.MEMOFLOW_VITE_BUNDLED_DEV === 'true' &&
    process.env.NODE_ENV !== 'test';
  // Rolldown's bundled dev defaults to lazy compilation. That is useful on a
  // local LAN, but each dynamic-import boundary becomes a request/compile round
  // trip over remote development links. Keep it explicitly tunable so the GCP
  // host-dev lane can prefer one stable upfront bundle instead.
  const useBundledDevLazy = env.MEMOFLOW_VITE_BUNDLED_DEV_LAZY !== 'false';

  // Specialized browser acceptance (web:e2e and web:e2e:ai-provider) spawn this dev server with
  // NODE_ENV=test. Workspace packages that are not source-aliased are served
  // from packages/*/dist, and a concurrent nx build rewriting those files made
  // Vite broadcast HMR full-reloads — page navigations that interrupted
  // mid-test flows and aborted in-flight session bootstrap fetches (#505).
  // A test run needs a static snapshot of the module graph: no HMR channel,
  // no dist watching. Development lanes keep stock HMR behavior.
  const isE2eServer = process.env.NODE_ENV === 'test';

  // Workspace packages resolve through their own export map; the `@memoflow/source`
  // condition points every subpath at its source entrypoint. Only the shared UI
  // library's `@/` root aliases stay explicit.
  const resolveAliases = [
    ...createWorkspaceAliasEntries(workspaceRoot),
    ...(isDev ? createUiVueRootAliasEntries(workspaceRoot) : []),
    {
      find: '@',
      replacement: path.resolve(configDir, './src'),
    },
  ];

  // Tailscale Serve keeps Vite bound to loopback but forwards the public MagicDNS
  // hostname through HTTPS. Allow only the configured public development hostname
  // instead of disabling Vite's host-header protection globally.
  let allowedDevHosts: string[] | undefined;
  if (isDev && env.MEMOFLOW_WEB_URL) {
    try {
      const hostname = new URL(env.MEMOFLOW_WEB_URL).hostname;
      if (
        hostname &&
        hostname !== 'localhost' &&
        hostname !== '127.0.0.1' &&
        hostname !== '[::1]'
      ) {
        allowedDevHosts = [hostname];
      }
    } catch {
      // API env validation owns URL diagnostics. Keep classic Vite defaults here.
    }
  }

  // Proxy target for API requests (local dev only)
  const proxyTarget = env.PROXY_TARGET_URL || env.API_URL || 'http://localhost:3000';

  const apiProxy: ProxyOptions = {
    target: proxyTarget,
    changeOrigin: true,
    secure: false,
    ws: true, // 支持 WebSocket
    // SSE 特定配置
    configure: (proxy) => {
      proxy.on('proxyRes', (proxyRes, req) => {
        // 确保 SSE 流不被缓冲和压缩
        if (req.url?.includes('/sse/')) {
          // 删除可能存在的压缩相关头
          delete proxyRes.headers['content-encoding'];
          // 防止下游再次压缩
          proxyRes.headers['x-no-compression'] = 'true';
        }
      });
      proxy.on('error', (err) => {
        console.error('[proxy]', err);
      });
    },
  };

  return {
    assetsInclude: ['**/*.icns'],
    experimental: {
      bundledDev: useBundledDev,
    },
    worker: {
      format: 'es',
    },
    // Keep app root, but read env files from workspace root
    root: configDir,
    envDir: workspaceRoot,
    envPrefix: 'VITE_',
    resolve: {
      alias: resolveAliases,
    },
    plugins: [
      localFixture && localFixturePlugin(),
      vue({
        template: {
          transformAssetUrls: {
            base: null,
            includeAbsolute: false,
          },
        },
      }),
      // Tailwind CSS 4 plugin — handles CSS-first configuration. The small
      // adapter above is bundled-dev-only and leaves classic dev/build untouched.
      ...createTailwindPlugins(useBundledDev),
      // #1690 C-a-3b: the pinned T3 mobile client artifact is built on demand
      // into dist/t3-mobile (`tools/runtime/t3/build-mobile-client.mjs`). Plain
      // browser builds ship without it; when present it is served as a static
      // on-demand module (`/t3-mobile/client.mjs`) and never imported statically.
      {
        name: 'memoflow-mobile-t3-client-artifact',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const url = req.url ?? '';
            const pathname = url.split('?')[0] ?? url;
            if (pathname !== '/t3-mobile/client.mjs' && pathname !== '/t3-mobile/revision') {
              next();
              return;
            }
            const file = path.resolve(workspaceRoot, 'dist', pathname.slice(1));
            if (!existsSync(file)) {
              res.statusCode = 404;
              res.setHeader('content-type', 'text/plain; charset=utf-8');
              res.end('client-unavailable');
              return;
            }
            res.statusCode = 200;
            res.setHeader('content-type', 'text/javascript; charset=utf-8');
            res.end(readFileSync(file));
          });
        },
        generateBundle() {
          const sourceDir = path.resolve(workspaceRoot, 'dist/t3-mobile');
          if (!existsSync(path.join(sourceDir, 'client.mjs'))) return;
          const bundlePath = path.resolve(workspaceRoot, 'dist/apps/web/t3-mobile/client.mjs');
          mkdirSync(path.dirname(bundlePath), { recursive: true });
          copyFileSync(path.join(sourceDir, 'client.mjs'), bundlePath);
          const revision = path.join(sourceDir, 'revision');
          if (existsSync(revision)) {
            copyFileSync(revision, path.join(path.dirname(bundlePath), 'revision'));
          }
        },
      },
      nxReadySignal(),
    ].filter(Boolean),
    server: {
      ...(localFixture ? { host: '127.0.0.1', cors: false } : {}),
      port: Number(env.VITE_DEV_PORT) || 5173,
      strictPort: true,
      open: false,
      allowedHosts: allowedDevHosts,
      middlewareMode: false,
      hmr: isE2eServer || localFixture ? false : undefined,
      // #505: a concurrent workspace build rewrites packages/*/dist while the
      // E2E server is live; never invalidate or re-serve those files mid-run.
      watch: isE2eServer ? { ignored: ['**/packages/*/dist/**'] } : undefined,
      // 完全禁用 Vite 的压缩中间件，避免破坏 SSE 流
      fs: {
        allow: ['..', '../../'],
      },
      // 添加代理配置,解决 EventSource 跨域问题
      // 仅在使用本地开发环境时启用代理
      proxy:
        mode === 'development'
          ? {
              '/api': apiProxy,
            }
          : undefined,
    },
    preview: {
      port: Number(env.VITE_DEV_PORT) || 5173,
      open: false,
    },
    build: {
      target: 'esnext',
      outDir: path.resolve(workspaceRoot, 'dist/apps/web'),
      sourcemap: isDev,
      emptyOutDir: true,
      rolldownOptions: useBundledDev
        ? {
            experimental: {
              devMode: {
                lazy: useBundledDevLazy,
              },
            },
          }
        : undefined,
    },
    test: {
      globals: true,
      environment: 'happy-dom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/__tests__/**/*.test.ts', 'src/**/*.spec.ts'],
      exclude: ['node_modules', 'dist', '.git', '.cache'],
      passWithNoTests: false,
      css: {
        modules: {
          classNameStrategy: 'non-scoped',
        },
      },
      // Mock CSS and asset imports
      server: {
        deps: {
          inline: [],
        },
      },
    },
  };
});
