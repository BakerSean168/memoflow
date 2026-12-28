import { request as httpRequest } from 'node:http';
import { createServer } from 'vite';
import { createFixture, localFixturePlugin } from '../local-fixture';
import { flushPromises, mount } from '@vue/test-utils';
import LocalProfile from './local/LocalProfile.vue';
import { useLocalProfile } from './local/client';
import { endpoint, failure, profile, type Request, type Reply } from './local/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('opt-in local Web fixture', () => {
  const id = () => crypto.randomUUID();
  const base = () => ({ client: id(), requestId: id(), version: 1 });
  function pair(dispatch: ReturnType<typeof createFixture>) {
    const context = base();
    const grant = dispatch({ ...context, method: 'confirm', profile });
    if (grant.kind !== 'ticket') throw new Error('Expected a fixture ticket');
    const exchange = { ...context, requestId: id(), method: 'exchange', ticket: grant.ticket };
    const session = dispatch(exchange);
    if (session.kind !== 'session') throw new Error('Expected a fixture session');
    expect(dispatch({ ...exchange, requestId: id() })).toMatchObject({ code: 'denied' });
    return { ...context, session: session.session };
  }

  it('excludes the local plugin from regular serve and builds', async () => {
    if (typeof viteConfig !== 'function') throw new Error('Expected a config factory');
    for (const [command, mode, enabled] of [
      ['serve', 'development', false],
      ['build', 'local-fixture', false],
      ['serve', 'local-fixture', true],
    ] as const) {
      const config = await viteConfig({ command, mode });
      expect(
        config.plugins?.some(
          (plugin) => plugin && 'name' in plugin && plugin.name === 'memoflow-local-fixture',
        ),
      ).toBe(enabled);
      if (enabled)
        expect(config.server).toMatchObject({ host: '127.0.0.1', cors: false, hmr: false });
    }
  });

  it('checks the actual listener port, Host and Origin before issuing a ticket', async () => {
    const server = await createServer({
      configFile: false,
      plugins: [localFixturePlugin()],
      server: { host: '127.0.0.1', port: 0, hmr: false },
      optimizeDeps: { noDiscovery: true },
      publicDir: false,
    });
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Missing listener');
      const host = '127.0.0.1:' + address.port;
      const origin = 'http://' + host;
      function post(Host: string, Origin: string) {
        return new Promise<{ status?: number; cache?: string; reply: Reply }>((resolve, reject) => {
          const req = httpRequest(
            origin + endpoint,
            { method: 'POST', headers: { Host, Origin, 'Content-Type': 'application/json' } },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () =>
                resolve({
                  status: res.statusCode,
                  cache: res.headers['cache-control'],
                  reply: JSON.parse(body),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ ...base(), method: 'confirm', profile }));
        });
      }
      for (const [h, o] of [
        [host, 'null'],
        [host, 'https://untrusted.example'],
        [host, 'http://127.0.0.1:1'],
        ['localhost:' + address.port, origin],
        ['127.0.0.1:1', origin],
      ]) {
        expect(await post(h, o)).toMatchObject({
          status: 403,
          cache: 'no-store',
          reply: { code: 'denied' },
        });
      }
      expect(await post(host, origin)).toMatchObject({
        status: 200,
        cache: 'no-store',
        reply: { kind: 'ticket' },
      });
    } finally {
      await server.close();
    }
  });

  it('rejects unknown methods, wrong profiles, versions, expired tickets and foreign sessions', () => {
    const dispatch = createFixture();
    const context = base();
    const confirm = { ...context, method: 'confirm', profile };
    expect(dispatch({ ...confirm, version: 2 })).toEqual(
      failure(context.requestId, 'incompatible'),
    );
    for (const wrong of [
      { ...confirm, method: 'ipc' },
      { ...confirm, profile: 'foreign' },
      { ...confirm, path: '/private/data' },
    ]) {
      expect(dispatch(wrong)).toEqual({ ...failure(expect.any(String), 'invalid') });
    }
    const grant = dispatch(confirm);
    if (grant.kind !== 'ticket') throw new Error('Missing ticket');
    const session = pair(dispatch);
    const list = { ...session, method: 'tasks.list' };
    expect(dispatch({ ...list, client: id() })).toMatchObject({ code: 'denied' });
    expect(dispatch({ ...list, session: id() })).toMatchObject({ code: 'denied' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try {
      expect(dispatch({ ...context, method: 'exchange', ticket: grant.ticket })).toMatchObject({
        code: 'denied',
      });
      expect(dispatch(list)).toMatchObject({ code: 'denied' });
    } finally {
      clock.mockRestore();
    }
  });

  it('deduplicates across reconnects, rejects changed payloads and fences stale writers', () => {
    const dispatch = createFixture();
    const session = pair(dispatch);
    const list = { ...session, method: 'tasks.list' };
    const snapshot = dispatch(list);
    if (snapshot.kind !== 'snapshot') throw new Error('Missing tasks');
    const write = {
      method: 'tasks.rename',
      task: snapshot.tasks[0].id,
      name: '改签车票',
      expectedVersion: 1,
      key: id(),
    };
    expect(dispatch({ ...session, ...write })).toMatchObject({ committed: true });
    dispatch({ ...session, method: 'disconnect' });
    expect(dispatch(list)).toMatchObject({ code: 'denied' });
    expect(dispatch({ ...session, ...write })).toMatchObject({ code: 'denied' });
    const fresh = pair(dispatch);
    const replay = { ...fresh, ...write };
    expect(dispatch(replay)).toMatchObject({
      committed: true,
      tasks: expect.arrayContaining([{ id: write.task, name: write.name, version: 2 }]),
    });
    expect(dispatch({ ...replay, name: '其他' })).toMatchObject({ code: 'conflict' });
    expect(dispatch({ ...replay, key: id() })).toMatchObject({ code: 'conflict' });
  });

  it.each(['stopped', 'locked', 'denied', 'incompatible', 'interrupted'] as const)(
    'recovers from %s without a cloud fallback',
    async (fault) => {
      const dispatch = createFixture();
      const peer = pair(dispatch);
      const view = useLocalProfile({ send: async (request) => dispatch(request) });
      expect(view.matches.value).toEqual([]);
      await view.confirm();
      const task = view.matches.value[0];
      view.edit(task);
      await view.simulate(fault);
      expect(view.state.value).toBe(fault);
      expect(view.matches.value).toEqual([]);
      expect(!!view.draft.value).toBe(fault === 'interrupted' || fault === 'stopped');
      if (fault === 'locked') {
        await view.confirm();
        expect(view.state.value).toBe('locked');
      }
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11000);
      try {
        if (fault === 'locked' || fault === 'denied') {
          expect(dispatch({ ...peer, method: 'tasks.list' })).toMatchObject({ code: 'denied' });
          expect(
            dispatch({
              ...peer,
              method: 'tasks.rename',
              task: task.id,
              key: id(),
              name: 'stale',
              expectedVersion: 1,
            }),
          ).toMatchObject({ code: 'denied' });
        }
        await view.confirm();
        expect(view.state.value).toBe('connected');
        view.disconnect();
        expect(view.state.value).toBe('idle');
        expect(view.matches.value).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('reconciles a lost save response without replay and reads the change in a fresh tab', async () => {
    const dispatch = createFixture();
    let writes = 0;
    const send = async (request: Request) => {
      const reply = dispatch(request);
      if (request.method !== 'tasks.rename') return reply;
      writes++;
      return failure(request.requestId, 'interrupted');
    };
    const view = useLocalProfile({ send });
    await view.confirm();
    view.query.value = '徒步';
    expect(view.matches.value).toHaveLength(1);
    view.edit(view.matches.value[0]);
    view.draft.value!.name = '新路线';
    await view.save();
    expect(view.state.value).toBe('interrupted');
    expect(view.draft.value?.name).toBe('新路线');
    await view.confirm();
    expect(view.draft.value).toBeUndefined();
    expect(writes).toBe(1);
    const other = useLocalProfile({ send });
    await other.confirm();
    other.query.value = '新路线';
    expect(other.matches.value[0].version).toBe(2);
    await other.simulate('denied');
    await view.refresh();
    expect(view.state.value).toBe('denied');
    expect(view.matches.value).toEqual([]);
  });

  it('keeps the ticket in a POST body and never puts it in the address or browser storage', async () => {
    const dispatch = createFixture();
    const href = location.href;
    const historyLength = history.length;
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      expect(url).toBe(endpoint);
      expect(options).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        mode: 'same-origin',
      });
      return Response.json(dispatch(JSON.parse(String(options?.body))));
    });
    const page = mount(LocalProfile, { attachTo: document.body });
    try {
      expect(post).not.toHaveBeenCalled();
      await page.get('button.primary').trigger('click');
      await flushPromises();
      expect(page.get('strong[role="status"]').text()).toBe('已连接');
      expect(post).toHaveBeenCalledTimes(3);
      expect(JSON.parse(String(post.mock.calls[1][1]?.body))).toMatchObject({
        method: 'exchange',
        ticket: expect.any(String),
      });
      await page.get('input[type="search"]').setValue('徒步');
      await flushPromises();
      expect(page.findAll('.task')).toHaveLength(1);
      await page.get('.task button').trigger('click');
      await page.get('input[aria-label="任务名称"]').setValue('周末徒步');
      await flushPromises();
      await page.get('button[type="submit"]').trigger('click');
      await flushPromises();
      expect(page.text()).toContain('已确认保存');
      expect(page.text()).toContain('周末徒步');
      expect(location.href).toBe(href);
      expect(history.length).toBe(historyLength);
      expect(localStorage.length + sessionStorage.length).toBe(0);
    } finally {
      page.unmount();
      post.mockRestore();
    }
  });
});
