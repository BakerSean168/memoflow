import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createFixture, localFixturePlugin } from '../local-fixture';
import { flushPromises, mount } from '@vue/test-utils';
import LocalProfile from './local/LocalProfile.vue';
import { useLocalProfile } from './local/client';
import { endpoint, failure, profile, type Request, type Reply } from './local/protocol';
import {
  buildGroupPayload,
  buildPayload,
  captureDraft,
  captureGroupPreviews,
  dedupeMatches,
  previewFields,
  restorePlan,
} from '../../chrome-extension/capture.js';
import {
  createPreviewController,
  createTransport,
  failure as extensionFailure,
} from '../../chrome-extension/client.js';
import {
  endpoint as extensionEndpoint,
  profiles as extensionProfiles,
  projects as extensionProjects,
} from '../../chrome-extension/config.js';
import {
  createAdapter as createExtensionAdapter,
  listener as createExtensionListener,
} from '../../chrome-extension/fixture';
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

describe('chrome extension restricted loopback fixture', () => {
  const id = () => crypto.randomUUID();
  const draft = () => {
    const captured = captureDraft({
      title: '需求说明\n',
      url: 'https://github.com/BakerSean168/memoflow/issues/1944?token=secret#section',
      selection: '第一行\n第二行',
    });
    if (!captured.ok) throw new Error(captured.reason);
    return captured.draft;
  };
  function pair(dispatch: ReturnType<typeof createExtensionAdapter>, profile: string) {
    const client = id();
    const confirm = {
      client,
      requestId: id(),
      version: 1,
      profile,
      method: 'confirm',
    };
    const grant = dispatch(confirm);
    if (grant.kind !== 'ticket') throw new Error('Expected extension ticket');
    const exchange = {
      client,
      requestId: id(),
      version: 1,
      profile,
      method: 'exchange',
      ticket: grant.ticket,
    };
    const session = dispatch(exchange);
    if (session.kind !== 'session') throw new Error('Expected extension session');
    return { client, version: 1, profile, session: session.session };
  }

  it('captures Chinese and multi-line selections while redacting URL fields from previews', () => {
    const captured = captureDraft({
      title: '  需求说明\n',
      url: 'https://github.com/BakerSean168/memoflow/issues/1944?token=secret&tab=2#fragment-secret',
      selection: '第一行\n第二行',
    });
    expect(captured).toMatchObject({
      ok: true,
      draft: {
        type: 'task',
        name: '需求说明',
        source: 'https://github.com/BakerSean168/memoflow/issues/1944',
        description: '第一行\n第二行',
        urlNotice: {
          removedQuery: true,
          removedFragment: true,
          sensitiveParams: ['token'],
        },
      },
    });
    if (!captured.ok) return;
    expect(JSON.stringify(captured.draft)).not.toContain('secret');
    const fields = previewFields(captured.draft);
    expect(fields.find((field) => field.key === 'type')?.value).toBe('任务');
    expect(fields.find((field) => field.key === 'source')?.value).toBe(
      'https://github.com/BakerSean168/memoflow/issues/1944',
    );
    expect(JSON.stringify(fields)).not.toContain('secret');
    expect(buildPayload(captured.draft)).toEqual({
      type: 'task',
      project: extensionProjects[0],
      name: '需求说明',
      source: 'https://github.com/BakerSean168/memoflow/issues/1944',
      description: '第一行\n第二行',
    });

    const empty = captureDraft({ title: '   ', url: 'https://example.com/docs?utm_source=x' });
    expect(empty).toMatchObject({
      ok: true,
      draft: {
        type: 'bookmark',
        name: 'example.com',
        source: 'https://example.com/docs',
        urlNotice: { removedQuery: true, removedFragment: false },
      },
    });
    if (!empty.ok) return;
    expect(
      buildPayload({ ...empty.draft, type: 'excerpt', description: '选文内容' }),
    ).toMatchObject({
      type: 'excerpt',
      description: '选文内容',
    });
    expect(() => buildPayload({ ...empty.draft, type: 'excerpt', description: '   ' })).toThrow(
      '选文内容不能为空',
    );
    expect(() =>
      buildPayload(
        { ...empty.draft, type: 'knowledge', project: extensionProjects[1] },
        extensionProfiles[0],
      ),
    ).toThrow('当前 Profile 无权写入该知识库目标');
    for (const url of [
      'chrome://settings',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'https://user:pass@example.com/private',
      'https://chromewebstore.google.com/detail/demo',
    ]) {
      expect(captureDraft({ title: '受限', url, selection: '' })).toMatchObject({ ok: false });
    }
  });

  it('keeps the MV3 permission list minimal and fixes the loopback adapter contract', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(
      readFileSync(path.join(here, '../../chrome-extension/manifest.json'), 'utf8'),
    );
    expect(manifest).toMatchObject({
      manifest_version: 3,
      incognito: 'not_allowed',
      host_permissions: ['http://127.0.0.1/*'],
    });
    expect([...manifest.permissions].sort()).toEqual([
      'activeTab',
      'contextMenus',
      'scripting',
      'storage',
    ]);
    expect([...manifest.optional_permissions].sort()).toEqual(['tabGroups', 'tabs']);
    for (const forbidden of [
      'cookies',
      'history',
      'webRequest',
      'management',
      'debugger',
      'downloads',
      'nativeMessaging',
      '<all_urls>',
    ]) {
      expect(JSON.stringify(manifest)).not.toContain(forbidden);
    }
    for (const file of ['background.js', 'preview.js', 'capture.js', 'client.js']) {
      const source = readFileSync(path.join(here, '../../chrome-extension', file), 'utf8');
      expect(source, file).not.toMatch(
        /chrome\.(cookies|history|webRequest|debugger|management|downloads)/,
      );
      expect(source, file).not.toMatch(/localStorage|sessionStorage/);
      expect(source, file).not.toMatch(/\binnerHTML\b/);
    }
    expect(
      readFileSync(path.join(here, '../../chrome-extension/background.js'), 'utf8'),
    ).not.toMatch(/setInterval|setTimeout/);
    expect(extensionEndpoint).toBe('http://127.0.0.1:5194/extension/fixture');
    const dispatch = createExtensionAdapter();
    const confirm = {
      client: id(),
      requestId: id(),
      version: 1,
      profile: extensionProfiles[0],
      method: 'confirm',
    };
    for (const bad of [
      { ...confirm, path: '/etc/passwd' },
      { ...confirm, method: 'captures.create' },
      { ...confirm, profile: 'foreign' },
      { ...confirm, version: 2 },
    ]) {
      expect(dispatch(bad)).toMatchObject({ kind: 'error' });
    }
  });

  it('previews fields, cancels without writing and deduplicates repeated saves', async () => {
    const dispatch = createExtensionAdapter();
    const requests: Array<{ method: string; key?: string }> = [];
    const send = async (request: { method: string; key?: string }) => {
      requests.push({ method: request.method, key: request.key });
      return dispatch(request);
    };
    const cancelled = createPreviewController({ send, initialDraft: draft() });
    await cancelled.connect();
    expect(cancelled.state.connection).toBe('connected');
    expect(cancelled.state.knowledge).toEqual([extensionProjects[0]]);
    cancelled.updateDraft({ description: '未保存' });
    cancelled.cancel();
    expect(cancelled.state).toMatchObject({
      canceled: true,
      draft: null,
      notice: '已取消，未保存任何内容。',
    });
    expect(requests.some((request) => request.method === 'captures.create')).toBe(false);

    const view = createPreviewController({ send, initialDraft: draft() });
    await view.connect();
    const first = view.save();
    const second = view.save();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(true);
    expect(secondResult).toBe(false);
    expect(view.state.submitted).toMatchObject({
      status: 'saved',
      link: expect.stringMatching(/\/extension\/fixture\/result\//),
    });
    expect(view.state.items).toHaveLength(1);
    const creates = requests.filter((request) => request.method === 'captures.create');
    expect(creates).toHaveLength(1);
    expect(await view.save()).toBe(true);
    expect(requests.filter((request) => request.method === 'captures.create')).toHaveLength(1);
    expect(await view.refresh()).toBe(true);
    expect(view.state.items).toHaveLength(1);
  });

  it('edits previews, surfaces duplicate hints and saves changed targets as a new record', async () => {
    const dispatch = createExtensionAdapter();
    const send = async (request: { requestId: string; method: string }) => dispatch(request);
    const view = createPreviewController({ send, initialDraft: draft() });
    await view.connect();
    view.updateDraft({
      source: 'https://example.com/issue?session=abc#part',
      name: '调整后的标题',
      description: '第一行\n第二行',
    });
    expect(view.state.fields.find((field) => field.key === 'source')?.value).toBe(
      'https://example.com/issue',
    );
    expect(view.state.urlNotice).toMatchObject({
      removedQuery: true,
      removedFragment: true,
      sensitiveParams: ['session'],
    });
    expect(JSON.stringify(view.state.fields)).not.toContain('abc');
    expect(await view.save()).toBe(true);

    const duplicateDraft = {
      ...draft(),
      name: '调整后的标题',
      source: 'https://example.com/issue',
    };
    expect(dedupeMatches(view.state.items, duplicateDraft)).toMatchObject([
      { project: extensionProjects[0], name: '调整后的标题' },
    ]);

    const changed = createPreviewController({
      send,
      initialDraft: { ...duplicateDraft, project: extensionProjects[1] },
    });
    await changed.connect();
    expect(changed.state.fields.find((field) => field.key === 'project')?.value).toBe(
      extensionProjects[1],
    );
    expect(dedupeMatches(changed.state.items, changed.state.draft)).toMatchObject([
      { project: extensionProjects[0] },
    ]);
    expect(await changed.save()).toBe(true);
    expect(
      changed.state.items.filter((item) => item.project === extensionProjects[1]),
    ).toHaveLength(1);
    await changed.disconnect();
    expect(changed.state).toMatchObject({
      connection: 'idle',
      items: [],
      knowledge: [],
      notice: '已断开并撤销本窗口连接。',
    });
    expect(changed.isConnected()).toBe(false);
    expect(await changed.connect()).toBe(true);
    expect(changed.state.items).toHaveLength(2);
  });

  it('resolves a lost create receipt by operation key without writing twice', async () => {
    const dispatch = createExtensionAdapter();
    const keys: string[] = [];
    let createCalls = 0;
    const send = async (request: { requestId: string; method: string; key?: string }) => {
      const reply = dispatch(request);
      if (request.method !== 'captures.create') return reply;
      createCalls++;
      keys.push(String(request.key));
      return extensionFailure(request.requestId, 'interrupted');
    };
    const view = createPreviewController({ send, initialDraft: draft() });
    await view.connect();
    expect(await view.save()).toBe(false);
    expect(createCalls).toBe(1);
    expect(view.state.submitted?.status).toBe('unknown');
    expect(view.state.connection).toBe('interrupted');
    expect(view.state.error).toMatchObject({ code: 'interrupted', phase: 'save' });
    expect(await view.retry()).toBe(true);
    expect(createCalls).toBe(1);
    expect(keys).toHaveLength(1);
    expect(view.state.connection).toBe('connected');
    expect(view.state.submitted).toMatchObject({
      status: 'saved',
      key: keys[0],
      link: expect.stringMatching(/\/extension\/fixture\/result\//),
    });
    expect(view.state.items).toHaveLength(1);

    let cancelCalls = 0;
    const cancelled = createPreviewController({
      send: async (request: { requestId: string; method: string }) => {
        if (request.method !== 'captures.create') return dispatch(request);
        cancelCalls++;
        return extensionFailure(request.requestId, 'interrupted');
      },
      initialDraft: draft(),
    });
    await cancelled.connect();
    expect(await cancelled.save()).toBe(false);
    expect(cancelled.state.submitted?.status).toBe('unknown');
    expect(cancelled.cancel()).toBe(true);
    expect(cancelled.state).toMatchObject({
      canceled: true,
      draft: null,
      submitted: null,
      notice: '已取消，未保存任何内容。',
    });
    expect(cancelCalls).toBe(1);
  });

  it('reports offline stops as unsaved, recovers after reconnect and handles locked or revoked sessions', async () => {
    const dispatch = createExtensionAdapter();
    let online = false;
    const send = async (request: { requestId: string; method: string }) => {
      if (!online) {
        return extensionFailure(
          request.requestId,
          request.method === 'confirm' ? 'stopped' : 'interrupted',
        );
      }
      return dispatch(request);
    };
    const view = createPreviewController({ send, initialDraft: draft() });
    expect(await view.save()).toBe(false);
    expect(view.state.error?.hint).toContain('当前未保存');
    expect(view.state.submitted).toBeNull();
    expect(await view.connect()).toBe(false);
    expect(view.state.connection).toBe('stopped');
    expect(view.state.error?.hint).toContain('未保存');
    online = true;
    expect(await view.connect()).toBe(true);
    expect(await view.save()).toBe(true);

    for (const fault of ['locked', 'denied'] as const) {
      const dispatchFault = createExtensionAdapter();
      const peer = pair(dispatchFault, extensionProfiles[0]);
      const controller = createPreviewController({
        send: async (request) => dispatchFault(request),
        initialDraft: draft(),
      });
      await controller.connect();
      await controller.simulateFault(fault);
      expect(controller.state.connection).toBe(fault);
      expect(controller.state.items).toEqual([]);
      expect(controller.isConnected()).toBe(false);
      expect(controller.state.needsReconfirm).toBe(fault === 'denied');
      expect(dispatchFault({ ...peer, requestId: id(), method: 'captures.list' })).toMatchObject({
        code: fault === 'locked' ? 'locked' : 'denied',
      });
      if (fault === 'locked') {
        expect(await controller.connect()).toBe(false);
        expect(controller.state.connection).toBe('locked');
      }
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11000);
      try {
        expect(dispatchFault({ ...peer, requestId: id(), method: 'captures.list' })).toMatchObject({
          code: 'denied',
        });
        expect(await controller.connect()).toBe(true);
        expect(controller.state.connection).toBe('connected');
        expect(await controller.save()).toBe(true);
      } finally {
        clock.mockRestore();
      }
    }
  });

  it('requires target reconfirmation after Profile switch and resets unfinished operations', async () => {
    const dispatch = createExtensionAdapter();
    const keys: string[] = [];
    let loseOnce = true;
    const send = async (request: { requestId: string; method: string; key?: string }) => {
      if (request.method === 'captures.create') {
        keys.push(String(request.key));
        if (loseOnce) {
          loseOnce = false;
          dispatch(request);
          return extensionFailure(request.requestId, 'interrupted');
        }
      }
      return dispatch(request);
    };
    const view = createPreviewController({ send, initialDraft: draft() });
    await view.connect();
    expect(await view.save()).toBe(false);
    expect(view.state.submitted?.status).toBe('unknown');
    await view.setProfile(extensionProfiles[1]);
    expect(view.state).toMatchObject({
      connection: 'idle',
      targetProfile: extensionProfiles[1],
      needsReconfirm: true,
      submitted: null,
    });
    expect(view.isConnected()).toBe(false);
    expect(await view.save()).toBe(false);
    expect(keys).toHaveLength(1);
    expect(await view.connect()).toBe(true);
    expect(view.state.knowledge).toEqual([]);
    view.updateDraft({ type: 'knowledge', project: extensionProjects[0] });
    expect(view.state.fields.find((field) => field.key === 'errors')?.value).toContain(
      '无权写入该知识库目标',
    );
    expect(await view.save()).toBe(false);
    expect(keys).toHaveLength(1);
    view.updateDraft({ type: 'task', project: extensionProjects[0] });
    expect(await view.save()).toBe(true);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('scopes records to the active Profile, deduplicates by key and denies unauthorized knowledge targets', () => {
    const dispatch = createExtensionAdapter();
    const first = pair(dispatch, extensionProfiles[0]);
    const create = {
      ...first,
      requestId: id(),
      method: 'captures.create',
      key: id(),
      data: {
        type: 'knowledge',
        project: extensionProjects[0],
        name: '笔记',
        source: 'https://example.com/page',
        description: '',
      },
    };
    const receipt = dispatch(create);
    expect(receipt).toMatchObject({
      kind: 'receipt',
      link: expect.stringContaining('/extension/fixture/result/'),
    });
    expect(dispatch({ ...create, requestId: id() })).toMatchObject({ kind: 'receipt' });
    expect(
      dispatch({ ...create, requestId: id(), data: { ...create.data, name: '改名' } }),
    ).toMatchObject({ code: 'conflict' });
    expect(
      dispatch({
        ...create,
        requestId: id(),
        key: id(),
        data: { ...create.data, project: extensionProjects[1] },
      }),
    ).toMatchObject({ code: 'denied' });

    const second = pair(dispatch, extensionProfiles[1]);
    expect(dispatch({ ...second, requestId: id(), method: 'captures.list' })).toMatchObject({
      kind: 'index',
      items: [],
      knowledge: [],
    });
    expect(
      dispatch({
        ...second,
        requestId: id(),
        method: 'captures.create',
        key: id(),
        data: create.data,
      }),
    ).toMatchObject({ code: 'denied' });
    expect(dispatch({ ...first, requestId: id(), method: 'captures.list' })).toMatchObject({
      code: 'denied',
    });

    const back = pair(dispatch, extensionProfiles[0]);
    expect(dispatch({ ...back, requestId: id(), method: 'captures.list' })).toMatchObject({
      kind: 'index',
      items: [{ project: extensionProjects[0], name: '笔记', type: 'knowledge' }],
      knowledge: [extensionProjects[0]],
    });
  });

  it('previews mixed tab groups, excludes restricted and sensitive URLs and restores subsets safely', () => {
    const groups = [
      { id: 7, title: '阅读', color: 'blue', windowId: 1 },
      { id: 8, title: '', color: 'red', windowId: 1 },
    ];
    const tabs = [
      {
        id: 1,
        windowId: 1,
        index: 0,
        groupId: 7,
        title: 'Issue',
        url: 'https://github.com/a/b/issues/1?token=secret#part',
      },
      {
        id: 2,
        windowId: 1,
        index: 1,
        groupId: 7,
        title: '',
        url: 'https://example.com/page',
      },
      { id: 3, windowId: 1, index: 2, groupId: 7, title: '设置', url: 'chrome://settings' },
      { id: 4, windowId: 1, index: 3, groupId: 8, title: 'Other', url: 'https://example.org/x' },
      { id: 5, windowId: 1, index: 4, groupId: -1, title: 'Loose', url: 'file:///etc/passwd' },
    ];
    const previews = captureGroupPreviews({ groups, tabs, windowId: 1 });
    const reading = previews.find((preview) => preview.id === 7);
    expect(reading).toMatchObject({
      name: '阅读',
      pages: [
        {
          name: 'Issue',
          source: 'https://github.com/a/b/issues/1',
          urlNotice: { removedQuery: true, removedFragment: true, sensitiveParams: ['token'] },
        },
        {
          name: 'example.com',
          source: 'https://example.com/page',
          urlNotice: { removedQuery: false, removedFragment: false, sensitiveParams: [] },
        },
      ],
      excluded: [{ name: '设置', reason: '仅支持不含凭据的 http/https 地址' }],
    });
    expect(previews.find((preview) => preview.id === 8)?.name).toBe('未命名标签组');
    expect(JSON.stringify(previews)).not.toContain('secret');

    const payload = buildGroupPayload({
      name: '阅读',
      project: extensionProjects[0],
      pages: reading?.pages ?? [],
    });
    expect(payload.pages.map((page) => page.name)).toEqual(['Issue', 'example.com']);
    const plan = restorePlan(payload, [{ url: 'https://github.com/a/b/issues/1?utm=1' }], [0, 1]);
    expect(plan).toMatchObject({
      ok: true,
      toOpen: [{ index: 1, name: 'example.com', source: 'https://example.com/page' }],
      skippedOpen: [{ index: 0, name: 'Issue', source: 'https://github.com/a/b/issues/1' }],
      excludedRestricted: [],
      unselected: [],
    });
    expect(restorePlan(payload, [], [1])).toMatchObject({
      ok: true,
      toOpen: [{ index: 1, name: 'example.com' }],
    });
    expect(restorePlan(payload, [], [])).toEqual({
      ok: false,
      error: '请至少勾选一个页面',
    });
    expect(
      restorePlan(
        {
          type: 'group',
          project: extensionProjects[0],
          name: '混合',
          pages: [
            { name: '受限', source: 'chrome://settings' },
            { name: '可开', source: 'https://example.com/' },
          ],
        },
        [],
        [0, 1],
      ),
    ).toMatchObject({
      ok: true,
      excludedRestricted: [{ index: 0, name: '受限', reason: '仅支持不含凭据的 http/https 地址' }],
      toOpen: [{ index: 1, name: '可开', source: 'https://example.com/' }],
    });
  });

  it('saves a selected tab group through the adapter and fetches its receipt for subset restore', async () => {
    const dispatch = createExtensionAdapter();
    const view = createPreviewController({
      send: async (request) => dispatch(request),
      initialDraft: draft(),
    });
    await view.connect();
    const preview = captureGroupPreviews({
      groups: [{ id: 1, title: '项目现场', windowId: 2 }],
      tabs: [
        {
          id: 1,
          windowId: 2,
          index: 0,
          groupId: 1,
          title: 'A',
          url: 'https://example.com/a?token=1',
        },
        { id: 2, windowId: 2, index: 1, groupId: 1, title: 'B', url: 'https://example.com/b' },
      ],
      windowId: 2,
    })[0];
    expect(preview.pages[0].urlNotice.sensitiveParams).toEqual(['token']);
    expect(
      await view.saveGroup({
        name: preview.name,
        project: extensionProjects[1],
        pages: preview.pages,
      }),
    ).toBe(true);
    expect(view.state.groupReceipt).toMatchObject({
      data: {
        type: 'group',
        project: extensionProjects[1],
        pages: [
          { name: 'A', source: 'https://example.com/a' },
          { name: 'B', source: 'https://example.com/b' },
        ],
      },
      link: expect.stringContaining('/extension/fixture/result/'),
    });
    expect(view.state.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'group',
          project: extensionProjects[1],
          name: '项目现场',
        }),
      ]),
    );
    const key = view.state.groupReceipt?.key;
    if (!key) throw new Error('Missing group receipt key');
    const fetched = await view.getCapture(key);
    expect(fetched.ok).toBe(true);
    expect(fetched.data).toMatchObject({ type: 'group' });
    const groupData = fetched.data as {
      type: 'group';
      project: string;
      name: string;
      pages: Array<{ name: string; source: string }>;
    };
    expect(restorePlan(groupData, [{ url: 'https://example.com/a?utm=1' }], [0, 1])).toMatchObject({
      ok: true,
      toOpen: [{ name: 'B', source: 'https://example.com/b' }],
      skippedOpen: [{ name: 'A', source: 'https://example.com/a' }],
    });
    expect(
      await view.saveGroup({
        name: '新名字',
        project: extensionProjects[1],
        pages: preview.pages,
      }),
    ).toBe(true);
    expect(view.state.items.filter((item) => item.type === 'group')).toHaveLength(2);
  });

  it('keeps the loopback transport fixed, cookie-less and redirect-free and rejects unexpected replies', async () => {
    const dispatch = createExtensionAdapter();
    const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
    const transport = createTransport({
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init: init as Record<string, unknown> });
        return Response.json(dispatch(JSON.parse(String(init?.body))));
      },
    });
    const confirm = {
      client: id(),
      requestId: id(),
      version: 1,
      profile: extensionProfiles[0],
      method: 'confirm',
    };
    expect(await transport.send(confirm)).toMatchObject({ kind: 'ticket' });
    expect(calls[0].url).toBe('http://127.0.0.1:5194/extension/fixture');
    expect(calls[0].init).toMatchObject({
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
    });
    const mismatched = createTransport({
      fetchImpl: async () => Response.json({ kind: 'ticket', requestId: 'foreign' }),
    });
    expect(await mismatched.send({ ...confirm, requestId: id() })).toMatchObject({
      code: 'incompatible',
    });
    const offline = createTransport({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    expect(await offline.send({ ...confirm, requestId: id() })).toMatchObject({ code: 'stopped' });
    expect(
      await offline.send({
        client: id(),
        requestId: id(),
        version: 1,
        profile: extensionProfiles[0],
        method: 'captures.list',
        session: id(),
      }),
    ).toMatchObject({ code: 'interrupted' });
  });

  it('rejects foreign origins and serves escaped result links from the loopback listener', async () => {
    const extensionId = 'a'.repeat(32);
    const server = createExtensionListener(extensionId);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing listener');
      const host = '127.0.0.1:' + address.port;
      const origin = 'chrome-extension://' + extensionId;
      const request = {
        client: id(),
        requestId: id(),
        version: 1,
        profile: extensionProfiles[0],
        method: 'confirm',
      };
      type LocalReply = Record<string, unknown> & { kind?: string; code?: string };
      function post(headers: Record<string, string>, body: unknown) {
        return new Promise<{
          status?: number;
          cache?: string;
          reply: LocalReply;
        }>((resolve, reject) => {
          const headersBase: Record<string, string> = {
            Host: host,
            Origin: origin,
            'Content-Type': 'application/json',
            ...headers,
          };
          const req = httpRequest(
            'http://' + host + '/extension/fixture',
            { method: 'POST', headers: headersBase },
            (res) => {
              let text = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                text += chunk;
              });
              res.on('end', () =>
                resolve({
                  status: res.statusCode,
                  cache: res.headers['cache-control'],
                  reply: JSON.parse(text),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify(body));
        });
      }
      for (const headers of [
        { Origin: 'https://untrusted.example' },
        { Host: 'localhost:' + address.port },
        { 'Content-Type': 'text/plain' },
      ]) {
        expect(await post(headers, request)).toMatchObject({
          status: 403,
          cache: 'no-store',
          reply: { code: 'denied' },
        });
      }
      const ticketReply = await post({}, request);
      expect(ticketReply).toMatchObject({ status: 200, reply: { kind: 'ticket' } });
      const ticket = ticketReply.reply.ticket as string;
      const exchange = {
        client: request.client,
        requestId: id(),
        version: 1,
        profile: request.profile,
        method: 'exchange',
        ticket,
      };
      const sessionReply = await post({}, exchange);
      expect(sessionReply).toMatchObject({ status: 200, reply: { kind: 'session' } });
      const session = sessionReply.reply.session as string;
      const key = id();
      const receipt = await post(
        {},
        {
          client: request.client,
          requestId: id(),
          version: 1,
          profile: request.profile,
          method: 'captures.create',
          session,
          key,
          data: {
            type: 'task',
            project: extensionProjects[0],
            name: '<b>任务</b>',
            source: 'https://example.com/page',
            description: '选文',
          },
        },
      );
      expect(receipt).toMatchObject({
        status: 200,
        reply: {
          kind: 'receipt',
          key,
          link: `http://${host}/extension/fixture/result/${key}`,
        },
      });
      function get(pathname: string) {
        return new Promise<{ status?: number; body: string }>((resolve, reject) => {
          const req = httpRequest(
            'http://' + host + pathname,
            { method: 'GET', headers: { Host: host } },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => resolve({ status: res.statusCode, body }));
            },
          );
          req.on('error', reject);
          req.end();
        });
      }
      const page = await get(new URL(String(receipt.reply.link)).pathname);
      expect(page.status).toBe(200);
      expect(page.body).toContain('&lt;b&gt;任务&lt;/b&gt;');
      expect(page.body).not.toContain('<b>任务</b>');
      expect((await get(`/extension/fixture/result/${id()}`)).status).toBe(404);
      expect((await get('/other')).status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
