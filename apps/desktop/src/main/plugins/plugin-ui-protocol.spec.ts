import { z } from 'zod';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_UI_PROTOCOL_VERSION,
  PLUGIN_UI_SCHEME,
  PluginManifestSchema,
  type PluginManifest,
  type PluginThemeTokens,
} from '@memoflow/plugin-contracts';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { MarkdownContextService, type PlatformContextService } from '@memoflow/ai';
import { PluginInstaller } from './plugin-installer';
import { isOfficialBodySenseProfilePresentation } from './plugin-ui-bridge';
import { parsePluginUiUrl } from './plugin-ui-protocol';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginSelectionStore } from './plugin-selection-store';
import { PluginToolRegistry } from './plugin-tool-registry';
import { composePlugins } from '../runtime/compose-plugins';
import { PluginUiFrameSession } from '../../renderer/plugins/plugin-ui-frame';

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

/** Minimal ustar writer: the installer must see a real tar.gz, not a fixture shortcut. */
function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

function pluginArchive(files: Readonly<Record<string, string | Buffer>>): Buffer {
  const checksums: Record<string, { sha256: string; size: number }> = {};
  const entries: Buffer[] = [];
  for (const [name, value] of Object.entries(files)) {
    const content = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    checksums[name] = {
      sha256: createHash('sha256').update(content).digest('hex'),
      size: content.length,
    };
    entries.push(tarEntry(name, content));
  }
  entries.push(tarEntry('checksums.json', Buffer.from(JSON.stringify(checksums))));
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function manifest(overrides: Partial<Record<string, unknown>> = {}): PluginManifest {
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: 'demo.body',
    version: '1.0.0',
    publisher: { id: 'demo' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html', 'ui/app.js', 'context/schema.json'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: {
      imports: ['memoflow.goal.read:selected', 'memoflow.task.propose'],
      exports: [],
    },
    context: {
      datasets: [
        {
          id: 'demo.body',
          schemaVersion: 1,
          objectTypes: ['metric'],
          layers: ['daily'],
          retention: {},
          sensitivity: 'private',
          writePolicy: 'user_confirmed',
        },
      ],
    },
    contributes: {},
    ...overrides,
  });
}

const theme: PluginThemeTokens = {
  mode: 'light',
  accent: 'brand-gold',
  color: {
    background: 'hsl(0 0% 100%)',
    surface: 'hsl(0 0% 100%)',
    foreground: 'hsl(240 10% 3.9%)',
    muted: 'hsl(240 3.8% 46%)',
    border: 'hsl(240 5.9% 90%)',
    accent: 'hsl(37 91% 40%)',
    danger: 'hsl(0 84.2% 60.2%)',
  },
  radius: { sm: '0.1875rem', md: '0.375rem', lg: '0.5625rem' },
  typography: { fontFamily: 'Inter, sans-serif', fontSizeBase: '16px' },
};

const goal = { ok: true, data: { id: 'goal-1', title: 'Train' } };

async function installedRuntime(
  options: {
    includeOutsideSymlink?: boolean;
    context?: PlatformContextService;
    pluginId?: string;
    source?: string;
    exports?: string[];
    toolsFor?: Parameters<typeof composePlugins>[0]['toolsFor'];
    selectionStore?: PluginSelectionStore;
    profileIdentity?: NonNullable<
      Parameters<typeof composePlugins>[0]['pluginUi']
    >['profileIdentity'];
  } = {},
) {
  const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-ui-'));
  const codeRoot = join(root, 'code');
  const contextOverrides = options.context
    ? {
        capabilities: {
          imports: [
            'memoflow.goal.read:selected',
            'memoflow.task.propose',
            'memoflow.context.read:own',
            'memoflow.context.write:own',
          ],
          exports: [],
        },
        context: {
          datasets: [
            {
              id: 'demo.body',
              schemaVersion: 1,
              objectTypes: ['assessment', 'training_plan'],
              layers: ['daily', 'digest'],
              retention: {},
              sensitivity: 'private',
              writePolicy: 'user_confirmed',
            },
          ],
        },
      }
    : {};
  const files: Record<string, string | Buffer> = {
    'manifest.json': JSON.stringify(
      manifest({
        ...contextOverrides,
        ...(options.pluginId
          ? {
              id: options.pluginId,
              publisher: { id: options.pluginId.split('.')[0] },
              capabilities: { imports: [], exports: options.exports ?? [] },
            }
          : {}),
      }),
    ),
    'ui/index.html':
      '<!doctype html><html><body><script type="module" crossorigin src="./app.js"></script></body></html>',
    'ui/app.js': 'window.parent.postMessage({ ok: true }, "*");',
    'context/schema.json': '{}',
  };
  const archive = pluginArchive(files);
  const installer = new PluginInstaller(codeRoot, (async (url: string) => {
    if (url.includes('/releases/'))
      return new Response(JSON.stringify({ tag_name: '1.0.0', assets: [] }), {
        status: 200,
      });
    return new Response(archive, { status: 200 });
  }) as never);
  const staged = await installer.stage(
    options.source ??
      (options.pluginId ? options.pluginId.split('.')[0] + '/fixture@1.0.0' : 'demo/body@1.0.0'),
  );
  const installed = await installer.commit(staged);
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const record: PluginInstallation = {
    ...installed,
    codeDirectory: installed.codeDirectory,
    state: 'enabled',
    generation: 1,
  };
  registry.installations.set(record.manifest.id, record);
  if (options.includeOutsideSymlink) {
    const outside = join(root, 'outside.html');
    await fs.writeFile(outside, '<html>outside</html>');
    await fs.symlink(outside, join(installed.codeDirectory, 'ui', 'escape.html'));
  }
  const goals = { getGoal: vi.fn(async () => goal) };
  const composed = composePlugins({
    db: db as never,
    paths: { pluginCodeRoot: codeRoot, pluginDataRoot: join(root, 'data') },
    registry,
    tools: new PluginToolRegistry(),
    toolsFor: options.toolsFor,
    capabilitySources: {
      goals: goals as never,
      ...(options.context ? { context: options.context } : {}),
    },
    pluginUi: {
      selection: {
        identityId: 'profile-1',
        selectedGoalIds: new Set(['goal-1']),
      },
      ...(options.selectionStore ? { selectionStore: options.selectionStore } : {}),
      profileIdentity: options.profileIdentity,
    },
  });
  return { root, codeRoot, record, registry, composed, goals };
}

describe('plugin UI sandbox: verified resource protocol', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  });

  it('serves only the verified installer cache and rejects traversal and symlink escapes', async () => {
    const runtime = await installedRuntime({ includeOutsideSymlink: true });
    roots.push(runtime.root);
    const descriptor = runtime.composed.ui.openSession('demo.body');

    expect(descriptor.url).toBe(
      `memoflow-plugin://demo.body/1.0.0/ui/index.html?session=${descriptor.session}`,
    );
    // The session id rides in the URL: the sandboxed frame has no other
    // channel to learn it before its first envelope.
    expect(new URL(descriptor.url).searchParams.get('session')).toBe(descriptor.session);
    // The query never participates in file resolution: same id/version/segments.
    expect(parsePluginUiUrl(descriptor.url)).toEqual(
      parsePluginUiUrl('memoflow-plugin://demo.body/1.0.0/ui/index.html'),
    );
    const entry = await runtime.composed.ui.resources({
      url: descriptor.url,
      method: 'GET',
    });
    expect(entry.status).toBe(200);
    expect(entry.body?.toString()).toContain('./app.js');
    expect(entry.headers['content-type']).toContain('text/html');
    // Sandbox defaults: no network, only the plugin's own scheme origin.
    expect(entry.headers['content-security-policy']).toContain("default-src 'none'");
    expect(entry.headers['content-security-policy']).toContain(
      'script-src memoflow-plugin://demo.body',
    );
    expect(entry.headers['permissions-policy']).toContain('geolocation=()');
    expect(entry.headers['content-security-policy']).toContain(
      'connect-src memoflow-plugin://demo.body/1.0.0/ui/',
    );

    const script = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/1.0.0/ui/app.js',
      method: 'GET',
    });
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toContain('text/javascript');
    expect(script.headers['access-control-allow-origin']).toBe('null');
    expect(script.headers['access-control-allow-credentials']).toBeUndefined();
    const schema = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/1.0.0/context/schema.json',
      method: 'GET',
    });
    expect(schema.status).toBe(200);
    expect(schema.headers['access-control-allow-origin']).toBeUndefined();

    const encodedTraversal = await runtime.composed.ui.resources({
      // Encoded separators survive URL normalization; decoding must reject them.
      url: 'memoflow-plugin://demo.body/1.0.0/ui/%2e%2e%2fmanifest.json',
      method: 'GET',
    });
    expect(encodedTraversal.status).toBe(400);
    expect(encodedTraversal.headers['x-memoflow-plugin-error']).toBe('INVALID_REQUEST');

    const absolute = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/1.0.0/%2Fetc%2Fpasswd',
      method: 'GET',
    });
    expect(absolute.status).toBe(400);

    const symlink = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/1.0.0/ui/escape.html',
      method: 'GET',
    });
    expect(symlink.status).toBe(404);

    const wrongVersion = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/2.0.0/ui/index.html',
      method: 'GET',
    });
    expect(wrongVersion.status).toBe(404);
    expect(wrongVersion.headers['x-memoflow-plugin-error']).toBe('VERSION_MISMATCH');

    const unknown = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://other.plugin/1.0.0/ui/index.html',
      method: 'GET',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.headers['x-memoflow-plugin-error']).toBe('NOT_INSTALLED');

    // A disabled plugin has no servable UI even though the verified files remain.
    runtime.record.state = 'disabled';
    const disabled = await runtime.composed.ui.resources({
      url: descriptor.url,
      method: 'GET',
    });
    expect(disabled.status).toBe(403);
    expect(disabled.headers['x-memoflow-plugin-error']).toBe('PLUGIN_NOT_ENABLED');
    expect(disabled.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('ignores non-GET requests', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const response = await runtime.composed.ui.resources({
      url: 'memoflow-plugin://demo.body/1.0.0/ui/index.html',
      method: 'POST',
    });
    expect(response.status).toBe(405);
  });
});

describe('plugin UI sandbox: bridge validation and capability calls', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  });

  async function frameSession(runtime: Awaited<ReturnType<typeof installedRuntime>>) {
    const descriptor = runtime.composed.ui.openSession(runtime.record.manifest.id);
    const frameWindow = { name: 'plugin-frame', postMessage: vi.fn() };
    const onInitialize = vi.fn();
    const session = new PluginUiFrameSession({
      frameWindow,
      descriptor,
      theme,
      transport: {
        request: (request) => runtime.composed.ui.remoteRequest(request),
      },
      onInitialize,
    });
    const message = (data: unknown, source: unknown = frameWindow) =>
      session.handleMessage({ source, data });
    const envelope = (method: string, params: unknown = {}, id = 'req-1') => ({
      protocol: PLUGIN_UI_PROTOCOL_VERSION,
      session: descriptor.session,
      id,
      method,
      params,
    });
    return {
      descriptor,
      frameWindow,
      session,
      message,
      envelope,
      onInitialize,
    };
  }

  it('inherits the current theme before initialize and pushes changes only to the live frame', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { session, descriptor, message, envelope, frameWindow } = await frameSession(runtime);
    const dark = { ...theme, mode: 'dark' as const };
    session.notifyThemeChanged(dark);
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    expect(await message(envelope('initialize'))).toMatchObject({
      action: 'reply',
      response: { ok: true, result: { theme: dark } },
    });
    session.notifyThemeChanged(theme);
    expect(frameWindow.postMessage).toHaveBeenCalledWith(
      { event: 'themeChanged', session: descriptor.session, theme },
      '*',
    );
    session.dispose();
    session.notifyThemeChanged(dark);
    expect(frameWindow.postMessage).toHaveBeenCalledTimes(1);
  });

  it('returns the bounded profile identity only on an explicit request and respects the host policy', async () => {
    const provider = vi.fn(async (pluginId: string) =>
      pluginId === 'bodysense.body' ? { displayName: 'Fixture owner', avatar: null } : undefined,
    );
    const runtime = await installedRuntime({
      pluginId: 'bodysense.body',
      source: 'BakerSean168/bodysense@1.0.0',
      profileIdentity: provider,
    });
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    const legacy = await message(envelope('hostContext'));
    expect(legacy).toMatchObject({ response: { ok: true } });
    expect(JSON.stringify(legacy)).not.toContain('profileIdentity');
    expect(provider).not.toHaveBeenCalled();
    expect(await message(envelope('hostContext', { includeProfileIdentity: true }))).toMatchObject({
      response: {
        ok: true,
        result: { profileIdentity: { displayName: 'Fixture owner', avatar: null } },
      },
    });
    const other = await installedRuntime({ profileIdentity: provider });
    roots.push(other.root);
    const otherFrame = await frameSession(other);
    const denied = await otherFrame.message(
      otherFrame.envelope('hostContext', { includeProfileIdentity: true }),
    );
    expect(denied).toMatchObject({ response: { ok: true } });
    expect(JSON.stringify(denied)).not.toContain('profileIdentity');
  });

  it('rejects an unknown plugin tool without closing the session', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    expect(
      await message(envelope('callTool', { capability: 'plugin.unknown.tool', input: {} })),
    ).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_TARGET_REJECTED' } },
    });
    expect(await message(envelope('initialize'))).toMatchObject({
      response: { ok: true },
    });
    await runtime.composed.supervisor.disable('demo.body');
    expect(
      await message(envelope('callTool', { capability: 'plugin.unknown.tool', input: {} })),
    ).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_STALE_SESSION' } },
    });
  });

  it('routes an enabled fixture export through its registered provider', async () => {
    const name = 'plugin.fixture.demo.get';
    const execute = vi.fn(async (input: unknown) => ({ fixture: input }));
    const runtime = await installedRuntime({
      pluginId: 'fixture.demo',
      exports: [name],
      toolsFor: () => [
        {
          name,
          description: 'Fixture',
          inputSchema: z.unknown(),
          outputSchema: z.unknown(),
          effect: 'read',
          requiredScope: name,
          timeoutMs: 1000,
          idempotency: 'none',
          execute,
        },
      ],
    });
    roots.push(runtime.root);
    runtime.record.state = 'installed';
    await runtime.composed.supervisor.enable('fixture.demo');
    const { message, envelope } = await frameSession(runtime);
    expect(
      await message(envelope('callTool', { capability: name, input: { id: 'fixture' } })),
    ).toMatchObject({
      response: {
        ok: true,
        result: { result: { fixture: { id: 'fixture' } } },
      },
    });
    expect(execute).toHaveBeenCalledOnce();
    await runtime.composed.supervisor.disable('fixture.demo');
    expect(await message(envelope('callTool', { capability: name, input: {} }))).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_STALE_SESSION' } },
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['plugin.bodysense.body.summary', {}],
    ['plugin.bodysense.body.assessment.get', { id: 'assessment' }],
    ['plugin.bodysense.body.training_plan.get', { id: 'plan' }],
  ])('returns the frozen unavailable result for %s', async (capability, input) => {
    const runtime = await installedRuntime({
      pluginId: 'bodysense.body',
      toolsFor: async () => (await import('./bodysense-tool-contracts')).bodySenseContractTools,
      exports: [
        'plugin.bodysense.body.summary',
        'plugin.bodysense.body.assessment.get',
        'plugin.bodysense.body.training_plan.get',
      ],
    });
    roots.push(runtime.root);
    runtime.record.state = 'installed';
    await runtime.composed.supervisor.enable('bodysense.body');
    const { message, envelope } = await frameSession(runtime);
    expect(await message(envelope('callTool', { capability, input }))).toMatchObject({
      response: {
        ok: true,
        result: {
          result: {
            source: 'bodysense',
            asOf: null,
            revision: null,
            status: 'UNAVAILABLE',
            error: { code: 'UNAVAILABLE' },
          },
        },
      },
    });
    await runtime.composed.supervisor.disable('bodysense.body');
  });

  it('validates source, nonce, protocol version, whitelist and schema', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { frameWindow, session, message, envelope, descriptor, onInitialize } =
      await frameSession(runtime);

    expect(await message(envelope('initialize'), { name: 'foreign' })).toMatchObject({
      action: 'ignore',
      error: { code: 'BRIDGE_BAD_SOURCE' },
    });
    expect(await message({ ...envelope('initialize'), session: 'x'.repeat(32) })).toMatchObject({
      action: 'reply',
      response: { ok: false, error: { code: 'BRIDGE_BAD_NONCE' } },
    });
    expect(await message({ ...envelope('initialize'), protocol: 2 })).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_UNSUPPORTED_VERSION' } },
    });
    expect(await message(envelope('runShell'))).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_UNKNOWN_METHOD' } },
    });
    expect(await message(envelope('callTool', { input: {} }))).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_INVALID_MESSAGE' } },
    });

    expect(onInitialize).not.toHaveBeenCalled();
    const init = await message(envelope('initialize'));
    expect(onInitialize).toHaveBeenCalledOnce();
    expect(init).toMatchObject({
      action: 'reply',
      response: {
        ok: true,
        result: {
          protocolVersion: PLUGIN_UI_PROTOCOL_VERSION,
          plugin: { id: 'demo.body', version: '1.0.0' },
          theme: { mode: 'light' },
        },
      },
    });
    const context = await message(envelope('hostContext'));
    expect(context).toMatchObject({
      response: {
        ok: true,
        result: {
          capabilities: ['memoflow.goal.read:selected', 'memoflow.task.propose'],
          datasets: [{ id: 'demo.body', layers: ['daily'] }],
        },
      },
    });

    session.dispose();
    expect(await message(envelope('initialize'))).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_STALE_SESSION' } },
    });
    expect(frameWindow).toBeTruthy();
    expect(descriptor.session).toBe(session.session);
  });

  it('delivers the session id via the entry URL so initialize can complete', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { descriptor, message } = await frameSession(runtime);
    // Without the session in the URL the sandboxed frame cannot build a valid
    // envelope: any guessed nonce is rejected with BRIDGE_BAD_NONCE.
    const guessed = await message({
      protocol: PLUGIN_UI_PROTOCOL_VERSION,
      session: 'x'.repeat(32),
      id: 'init-guessed',
      method: 'initialize',
      params: {},
    });
    expect(guessed).toMatchObject({
      action: 'reply',
      response: { ok: false, error: { code: 'BRIDGE_BAD_NONCE' } },
    });
    // The frame reads its session from the URL it was loaded with.
    const delivered = new URL(descriptor.url).searchParams.get('session');
    expect(delivered).toBe(descriptor.session);
    const init = await message({
      protocol: PLUGIN_UI_PROTOCOL_VERSION,
      session: delivered,
      id: 'init-from-url',
      method: 'initialize',
      params: {},
    });
    expect(init).toMatchObject({
      action: 'reply',
      response: {
        ok: true,
        result: {
          protocolVersion: PLUGIN_UI_PROTOCOL_VERSION,
          plugin: { id: 'demo.body', version: '1.0.0' },
          theme: { mode: 'light' },
        },
      },
    });
  });

  it('routes callTool through the capability proxy and matches the owner port result', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    const call = await message(
      envelope('callTool', {
        capability: 'memoflow.goal.read:selected',
        input: 'goal-1',
      }),
    );
    expect(call).toMatchObject({
      response: { ok: true, result: { result: goal } },
    });
    // Same input, same answer as the existing owner port the facade wraps.
    expect(await runtime.goals.getGoal('goal-1', 'profile-1')).toEqual(goal);

    const undeclared = await message(
      envelope('callTool', {
        capability: 'memoflow.knowledge.read:selected',
        input: {},
      }),
    );
    expect(undeclared).toMatchObject({
      response: {
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_DECLARED' },
      },
    });

    const hostileMethod = await runtime.composed.ui.remoteRequest({
      protocol: PLUGIN_UI_PROTOCOL_VERSION,
      session: (await frameSession(runtime)).descriptor.session,
      method: 'initialize',
      params: {},
    });
    expect(hostileMethod).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_UNKNOWN_METHOD' },
    });
  });

  it('routes a context.write:own callTool into the shared context service', async () => {
    const contextRoot = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-context-'));
    const files = join(contextRoot, 'files');
    const service = new MarkdownContextService(files, `file:${join(files, 'context-index.db')}`);
    await service.rebuildIndex();
    try {
      const runtime = await installedRuntime({ context: service });
      roots.push(runtime.root);
      const { message, envelope } = await frameSession(runtime);

      const input = {
        datasetId: 'demo.body',
        objectType: 'assessment',
        objectId: 'assessment-1',
        revision: null,
        status: 'user_confirmed',
        sourceRef: 'assessment:assessment-1',
        observedAt: '2026-12-06',
        layer: 'daily',
        summary: '# Assessment\n膝盖 无痛',
      };
      const written = await message(
        envelope('callTool', {
          capability: 'memoflow.context.write:own',
          input,
        }),
      );
      expect(written).toMatchObject({
        response: {
          ok: true,
          result: {
            result: {
              datasetId: 'demo.body',
              objectType: 'assessment',
              objectId: 'assessment-1',
              layer: 'daily',
            },
          },
        },
      });
      expect(await service.search('无痛', { datasetId: 'demo.body' })).toHaveLength(1);

      const read = await message(
        envelope('callTool', {
          capability: 'memoflow.context.read:own',
          input: { datasetId: 'demo.body' },
        }),
      );
      expect(read).toMatchObject({
        response: {
          ok: true,
          result: {
            result: [{ objectId: 'assessment-1', datasetId: 'demo.body' }],
          },
        },
      });
    } finally {
      await service.close();
      await fs.rm(contextRoot, { recursive: true, force: true });
    }
  });

  it('invalidates the old nonce and pushes a frame-close when the supervisor disables', async () => {
    const runtime = await installedRuntime();
    roots.push(runtime.root);
    const { descriptor, message, envelope } = await frameSession(runtime);
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const handed = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const schemes: string[] = [];
    runtime.composed.ui.attach({
      protocol: {
        handle: (scheme) => schemes.push(scheme),
        unhandle: () => undefined,
      },
      ipc: {
        handle: (channel, listener) => handed.set(channel, listener),
        removeHandler: (channel) => handed.delete(channel),
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    });
    expect(schemes).toEqual([PLUGIN_UI_SCHEME]);
    expect(handed.has(PluginChannels.UI_REQUEST)).toBe(true);

    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-1',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });

    // Real supervisor path: generation++ + state='disabled' + frame teardown push.
    await runtime.composed.supervisor.disable('demo.body');
    expect(runtime.registry.installations.get('demo.body')?.state).toBe('disabled');
    expect(sent).toContainEqual({
      channel: PluginChannels.UI_SESSION_CLOSED,
      payload: { pluginId: 'demo.body', session: descriptor.session },
    });

    const stale = await message(
      envelope('callTool', {
        capability: 'memoflow.goal.read:selected',
        input: 'goal-1',
      }),
    );
    expect(stale).toMatchObject({
      response: { ok: false, error: { code: 'BRIDGE_STALE_SESSION' } },
    });

    runtime.composed.ui.detach();
    expect(handed.size).toBe(0);
  });

  it('composes the selected set from slash references and the open panel object', async () => {
    const selection = new PluginSelectionStore('profile-1');
    const runtime = await installedRuntime({ selectionStore: selection });
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    const sent: Array<{ channel: string; payload: unknown }> = [];
    runtime.composed.ui.attach({
      protocol: { handle: () => undefined, unhandle: () => undefined },
      ipc: {
        handle: () => undefined,
        removeHandler: () => undefined,
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    });

    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1', label: 'Train' }],
      panel: { kind: 'goal', id: 'goal-2', label: 'Recover' },
    });

    // Both sources resolve through the same `:selected` capability.
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-1',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-2',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });
    expect(await message(envelope('hostContext'))).toMatchObject({
      response: {
        ok: true,
        result: {
          selection: {
            revision: 1,
            entities: [
              { kind: 'goal', id: 'goal-1' },
              { kind: 'goal', id: 'goal-2' },
            ],
          },
        },
      },
    });
    // The frame is pushed the same revision Main resolved the call against.
    expect(sent).toContainEqual({
      channel: PluginChannels.SELECTION_CHANGED,
      payload: {
        revision: 1,
        entities: [
          { kind: 'goal', id: 'goal-1', label: 'Train' },
          { kind: 'goal', id: 'goal-2', label: 'Recover' },
        ],
      },
    });
    runtime.composed.ui.detach();
  });

  it('drops the panel object when the business panel closes', async () => {
    const selection = new PluginSelectionStore('profile-1');
    const runtime = await installedRuntime({ selectionStore: selection });
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-2',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });

    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: null,
    });

    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-2',
        }),
      ),
    ).toMatchObject({
      response: {
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
      },
    });
    expect(await message(envelope('hostContext'))).toMatchObject({
      response: {
        ok: true,
        result: { selection: { entities: [{ kind: 'goal', id: 'goal-1' }] } },
      },
    });
  });

  it('keeps a user-removed entity out until it is selected or opened again', async () => {
    const selection = new PluginSelectionStore('profile-1');
    const runtime = await installedRuntime({ selectionStore: selection });
    roots.push(runtime.root);
    const { message, envelope } = await frameSession(runtime);
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });

    selection.remove({ kind: 'goal', id: 'goal-1' });
    // The same composer snapshot must not resurrect the removed reference.
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-1',
        }),
      ),
    ).toMatchObject({
      response: {
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
      },
    });
    // Deselecting, then selecting again is a new selection.
    selection.update({ composer: [], panel: { kind: 'goal', id: 'goal-2' } });
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-1',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });

    // A removed panel object stays out while that object remains open...
    selection.remove({ kind: 'goal', id: 'goal-2' });
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-2',
        }),
      ),
    ).toMatchObject({
      response: {
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
      },
    });
    // ...and returning after closing and reopening the panel re-adds it.
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: null,
    });
    selection.update({
      composer: [{ kind: 'goal', id: 'goal-1' }],
      panel: { kind: 'goal', id: 'goal-2' },
    });
    expect(
      await message(
        envelope('callTool', {
          capability: 'memoflow.goal.read:selected',
          input: 'goal-2',
        }),
      ),
    ).toMatchObject({ response: { ok: true } });
  });
});

it('requires a recognized host-recorded source for the BodySense presentation policy', () => {
  const official = {
    manifest: { id: 'bodysense.body' },
    repository: 'https://github.com/BakerSean168/bodysense',
  };
  expect(isOfficialBodySenseProfilePresentation(official)).toBe(true);
  expect(
    isOfficialBodySenseProfilePresentation({
      ...official,
      repository: 'https://github.com/example/other',
    }),
  ).toBe(false);
  expect(isOfficialBodySenseProfilePresentation({ manifest: official.manifest })).toBe(false);
  expect(
    isOfficialBodySenseProfilePresentation({ ...official, manifest: { id: 'example.other' } }),
  ).toBe(false);
});
