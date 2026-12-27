import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadClientEnv } from '../../../tools/runtime/vite-env';
import viteConfig from '../vite.config';
import goalReferenceFixtureViteConfig from '../e2e/goal/reference/vite.config';
import schedulePresentationViteConfig from '../e2e/schedule/presentation-authority/vite.config';
import taskVisualGrammarFixtureViteConfig from '../e2e/task/visual-grammar/vite.config';

interface AliasEntry {
  find: string | RegExp;
  replacement: string;
}

/**
 * Resolve a workspace specifier through a Vite alias table.
 *
 * Workspace packages resolve through their own export map: the alias entries
 * are rendered from the `@memoflow/source` condition of every package, so the
 * table is the single source of truth for "which file does this specifier
 * reach".
 */
function workspaceAliasTarget(aliases: unknown, specifier: string): string | undefined {
  const entries = (aliases ?? []) as AliasEntry[];
  for (const entry of entries) {
    const matches =
      typeof entry.find === 'string' ? entry.find === specifier : entry.find.test(specifier);
    if (matches) return String(entry.replacement).replace(/\\/g, '/');
  }
  return undefined;
}

describe('web Vite development configuration', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('shares host-dev ports with Desktop without loading the API environment', () => {
    vi.stubEnv('PROXY_TARGET_URL', undefined);
    vi.stubEnv('API_URL', undefined);
    vi.stubEnv('VITE_DEV_PORT', undefined);
    vi.stubEnv('JWT_SECRET', 'server-only');
    const root = '/nonexistent-memoflow-client-env';
    const dev = loadClientEnv('development', root);
    expect(dev.VITE_DEV_PORT).toBe('20220');
    expect(dev.PROXY_TARGET_URL).toBe('http://localhost:20221');
    expect(dev).not.toHaveProperty('JWT_SECRET');
    expect(loadClientEnv('production', root)).not.toHaveProperty('PROXY_TARGET_URL');
    vi.stubEnv('PROXY_TARGET_URL', 'http://localhost:3001');
    expect(loadClientEnv('development', root).PROXY_TARGET_URL).toBe('http://localhost:3001');
  });
  it('routes both versioned APIs and Better Auth through the shared /api boundary', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const config = await viteConfig({
      command: 'serve',
      mode: 'development',
      isSsrBuild: false,
      isPreview: false,
    });

    expect(config.server?.proxy).toHaveProperty('/api');
    expect(config.server?.proxy).not.toHaveProperty('/api/v1');
  });

  it('enables bundled dev for the persistent development lane', async () => {
    vi.stubEnv('MEMOFLOW_VITE_BUNDLED_DEV', 'true');
    vi.stubEnv('MEMOFLOW_VITE_BUNDLED_DEV_LAZY', 'false');
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      expect(config.experimental?.bundledDev).toBe(true);
      expect(config.build?.rolldownOptions).toMatchObject({
        experimental: { devMode: { lazy: false } },
      });
      // Workspace packages resolve through their package export map: the
      // `@memoflow/source` condition points every subpath at its source file,
      // and the alias table is rendered from those conditions.
      for (const [specifier, sourcePath] of [
        ['@memoflow/http-client', 'packages/http-client/src/index.ts'],
        ['@memoflow/time', 'packages/time/src/index.ts'],
        ['@memoflow/utils/shared', 'packages/utils/src/shared/index.ts'],
      ] as const) {
        expect(workspaceAliasTarget(config.resolve?.alias, specifier), specifier).toContain(
          sourcePath,
        );
      }
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('can opt back into bundled-dev lazy compilation for local A/B diagnostics', async () => {
    vi.stubEnv('MEMOFLOW_VITE_BUNDLED_DEV', 'true');
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    const previousLazy = process.env.MEMOFLOW_VITE_BUNDLED_DEV_LAZY;
    process.env.NODE_ENV = 'development';
    process.env.MEMOFLOW_VITE_BUNDLED_DEV_LAZY = 'true';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      expect(config.experimental?.bundledDev).toBe(true);
      expect(config.build?.rolldownOptions).toMatchObject({
        experimental: { devMode: { lazy: true } },
      });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousLazy === undefined) delete process.env.MEMOFLOW_VITE_BUNDLED_DEV_LAZY;
      else process.env.MEMOFLOW_VITE_BUNDLED_DEV_LAZY = previousLazy;
    }
  });

  it('allows the configured MagicDNS development host without disabling host checks', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousWebUrl = process.env.MEMOFLOW_WEB_URL;
    process.env.MEMOFLOW_WEB_URL = 'https://gcp-dev-01.example.ts.net:20220';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      expect(config.server?.allowedHosts).toEqual(['gcp-dev-01.example.ts.net']);
      expect(config.server?.strictPort).toBe(true);
    } finally {
      if (previousWebUrl === undefined) delete process.env.MEMOFLOW_WEB_URL;
      else process.env.MEMOFLOW_WEB_URL = previousWebUrl;
    }
  });

  it('guards Tailwind classic hot-update handling in bundled dev', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });
      const plugin = config.plugins?.find(
        (candidate) =>
          candidate !== null &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate) &&
          'name' in candidate &&
          candidate.name === '@tailwindcss/vite:generate:serve',
      );
      const hotUpdate = plugin && 'hotUpdate' in plugin ? plugin.hotUpdate : undefined;

      expect(typeof hotUpdate).toBe('function');
      if (typeof hotUpdate !== 'function') return;

      const result = hotUpdate.call(
        {} as never,
        {
          type: 'update',
          file: '/tmp/memoflow-bundled-dev-probe.vue',
          modules: [],
          timestamp: Date.now(),
          read: async () => '',
        } as never,
      );

      expect(result).toBeUndefined();
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('keeps Playwright and test lanes on the classic unbundled server', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      expect(config.experimental?.bundledDev).toBe(false);
      // The classic unbundled server still resolves workspace packages from
      // source: the alias table is rendered from the package export maps, so a
      // concurrent `packages/*/dist` rewrite cannot change the served module
      // graph.
      expect(workspaceAliasTarget(config.resolve?.alias, '@memoflow/http-client')).toContain(
        'packages/http-client/src/index.ts',
      );
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('resolves Repository and Schedule UI from source on the cold E2E lane', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      // #598: the nightly audit runs on a cold checkout with no packages/*/dist.
      // Every UI package the app shell imports must resolve to source, including
      // each exported subpath, or the shell never loads and every spec times out.
      for (const [specifier, sourcePath] of [
        ['@memoflow/repository-ui', 'packages/repository-ui/src/index.ts'],
        ['@memoflow/repository-ui/host', 'packages/repository-ui/src/repository-ui-host.ts'],
        ['@memoflow/schedule-ui', 'packages/schedule-ui/src/index.ts'],
        ['@memoflow/schedule-ui/host', 'packages/schedule-ui/src/schedule-ui-host.ts'],
      ] as const) {
        expect(workspaceAliasTarget(config.resolve?.alias, specifier), specifier).toContain(
          sourcePath,
        );
      }
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('freezes the module graph for E2E lanes: no HMR full-reloads, no dist watching', async () => {
    expect(typeof viteConfig).toBe('function');
    if (typeof viteConfig !== 'function') return;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      // #505: concurrent workspace builds rewrote packages/*/dist and Vite
      // broadcast full-reloads that navigated test pages mid-flow. E2E must
      // serve a static snapshot of the graph.
      expect(config.server?.hmr).toBe(false);
      expect(config.server?.watch?.ignored).toEqual(['**/packages/*/dist/**']);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }

    process.env.NODE_ENV = 'development';
    try {
      const config = await viteConfig({
        command: 'serve',
        mode: 'development',
        isSsrBuild: false,
        isPreview: false,
      });

      // Development lanes keep stock HMR and watcher behavior.
      expect(config.server?.hmr).toBeUndefined();
      expect(config.server?.watch).toBeUndefined();
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });
});

describe('E2E fixture Vite configuration', () => {
  // #598: fixture builds run on a cold checkout with no packages/*/dist. Their
  // entry points boot the shared visual app, which loads the app-vue DI barrel
  // and therefore @memoflow/repository-ui (bare and ./host) at module load.
  for (const [name, config] of [
    ['goal-reference', goalReferenceFixtureViteConfig],
    ['schedule-presentation-authority', schedulePresentationViteConfig],
    ['task-visual-grammar', taskVisualGrammarFixtureViteConfig],
  ] as const) {
    it(`resolves Repository UI from source on the cold lane: ${name}`, () => {
      for (const [specifier, sourcePath] of [
        ['@memoflow/repository-ui/host', 'packages/repository-ui/src/repository-ui-host.ts'],
        ['@memoflow/repository-ui', 'packages/repository-ui/src/index.ts'],
      ] as const) {
        expect(
          workspaceAliasTarget(config.resolve?.alias, specifier),
          `${name}: ${specifier}`,
        ).toContain(sourcePath);
      }
    });
  }
});
