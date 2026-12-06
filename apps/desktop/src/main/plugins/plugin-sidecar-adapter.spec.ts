import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
import { createSidecarToolProvider } from './plugin-sidecar-adapter';
import { PluginLocalToolProviderRegistry } from './plugin-local-tool-provider';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginToolRegistry } from './plugin-tool-registry';
import { composePlugins } from '../runtime/compose-plugins';

const PLUGIN_ID = 'fixture.sidecar';
const FIXTURE = fileURLToPath(new URL('./plugin-sidecar.fixture.mjs', import.meta.url));
const SILENT = fileURLToPath(new URL('./plugin-sidecar-silent.fixture.mjs', import.meta.url));

function rawManifest(): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: PLUGIN_ID,
    version: '1.0.0',
    publisher: { id: 'fixture' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: {
      imports: [],
      exports: ['plugin.fixture.sidecar.echo', 'plugin.fixture.sidecar.crash'],
    },
    context: { datasets: [] },
    contributes: {},
  };
}

function manifest(withSidecar: boolean, handshakeTimeoutMs = 5_000): PluginManifest {
  return PluginManifestSchema.parse({
    ...rawManifest(),
    ...(withSidecar
      ? {
          sidecar: {
            protocol: 'mcp-stdio',
            binaries: {
              linux: 'bin/sidecar.mjs',
              darwin: 'bin/sidecar.mjs',
              win32: 'bin/sidecar.mjs',
            },
            handshakeTimeoutMs,
          },
        }
      : {}),
  });
}

function makeRecord(
  codeDirectory: string,
  withSidecar: boolean,
  handshakeTimeoutMs?: number,
): PluginInstallation {
  return {
    manifest: manifest(withSidecar, handshakeTimeoutMs),
    repository: 'https://github.com/fixture/sidecar',
    codeDirectory,
    state: 'installed',
    generation: 1,
  };
}

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

interface Fixture {
  root: string;
  codeDirectory: string;
}

async function prepare(fixture: string): Promise<Fixture> {
  const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-sidecar-'));
  const codeDirectory = join(root, 'code', PLUGIN_ID, '1.0.0');
  const bin = join(codeDirectory, 'bin');
  await fs.mkdir(bin, { recursive: true });
  const binary = join(bin, 'sidecar.mjs');
  await fs.copyFile(fixture, binary);
  await fs.chmod(binary, 0o755);
  return { root, codeDirectory };
}

async function readPid(codeDirectory: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return Number(await fs.readFile(join(codeDirectory, 'sidecar.pid'), 'utf8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error('sidecar did not record its pid');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!isAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`sidecar pid ${pid} is still alive`);
}

function composedFor(root: string, record: PluginInstallation) {
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  registry.installations.set(record.manifest.id, record);
  const tools = new PluginToolRegistry();
  const composed = composePlugins({
    db: db as never,
    paths: { pluginCodeRoot: join(root, 'code'), pluginDataRoot: join(root, 'data') },
    registry,
    tools,
  });
  return { registry, tools, composed };
}

type Handler = (input: Record<string, unknown>) => Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}>;

function fakeMcpServer() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
      handlers.set(name, handler);
    }),
  };
}

function toolContext() {
  return {
    authorize: vi.fn(async () => {}),
    track: async <T>(work: () => Promise<T>) => work(),
    signal: new AbortController().signal,
  } as never;
}

describe('plugin sidecar adapter', () => {
  it('spawns a declared sidecar on enable, forwards calls and reaps it on disable', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const { registry, tools, composed } = composedFor(root, makeRecord(codeDirectory, true));
    try {
      await composed.supervisor.enable(PLUGIN_ID);
      expect(registry.installations.get(PLUGIN_ID)?.state).toBe('enabled');
      expect(tools.list()).toEqual(['plugin_fixture_sidecar_echo', 'plugin_fixture_sidecar_crash']);

      const server = fakeMcpServer();
      tools.registerTools(server as never, toolContext());
      const handler = server.handlers.get('plugin_fixture_sidecar_echo')!;
      await expect(handler({ value: 'hi' })).resolves.toEqual({
        content: [{ type: 'text', text: JSON.stringify({ echo: 'hi' }) }],
      });

      const pid = await readPid(codeDirectory);
      await composed.supervisor.disable(PLUGIN_ID);
      await waitDead(pid);
      expect(tools.list()).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('leaves an installation without a sidecar declaration with no tools', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const { registry, tools, composed } = composedFor(root, makeRecord(codeDirectory, false));
    try {
      await composed.supervisor.enable(PLUGIN_ID);
      expect(registry.installations.get(PLUGIN_ID)?.state).toBe('enabled');
      expect(tools.list()).toEqual([]);
    } finally {
      await composed.supervisor.disable(PLUGIN_ID);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails enable on a handshake timeout and leaves no orphan process', async () => {
    const { root, codeDirectory } = await prepare(SILENT);
    const { registry, tools, composed } = composedFor(root, makeRecord(codeDirectory, true, 1_000));
    try {
      await expect(composed.supervisor.enable(PLUGIN_ID)).rejects.toThrow(
        'SIDECAR_HANDSHAKE_TIMEOUT',
      );
      expect(registry.installations.get(PLUGIN_ID)?.state).toBe('installed');
      expect(tools.list()).toEqual([]);
      await waitDead(await readPid(codeDirectory));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails calls with a closed code after the sidecar crashes instead of replaying output', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const { tools, composed } = composedFor(root, makeRecord(codeDirectory, true));
    try {
      await composed.supervisor.enable(PLUGIN_ID);
      const server = fakeMcpServer();
      tools.registerTools(server as never, toolContext());
      const echo = server.handlers.get('plugin_fixture_sidecar_echo')!;
      const crash = server.handlers.get('plugin_fixture_sidecar_crash')!;

      await expect(echo({ value: 'before' })).resolves.toEqual({
        content: [{ type: 'text', text: JSON.stringify({ echo: 'before' }) }],
      });
      await expect(crash({})).resolves.toEqual({
        isError: true,
        content: [{ type: 'text', text: 'UNAVAILABLE' }],
      });
      // No stale output: the dead kernel cannot answer a later call.
      await expect(echo({ value: 'after' })).resolves.toEqual({
        isError: true,
        content: [{ type: 'text', text: 'UNAVAILABLE' }],
      });
    } finally {
      await composed.supervisor.destroy().catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('kills the process and rejects late calls after dispose', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
    });
    try {
      const tools = await provider.toolsFor(record);
      expect(tools).toHaveLength(2);
      const pid = await readPid(codeDirectory);
      await provider.dispose?.();
      await waitDead(pid);
      await expect(
        tools[0].execute({ value: 'late' }, new AbortController().signal),
      ).rejects.toThrow('SIDECAR_UNAVAILABLE');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects traversal and absolute binary paths before spawning', async () => {
    const base = rawManifest();
    for (const binary of ['../escape', '/usr/bin/node', 'C:/windows/system32', '']) {
      expect(() =>
        PluginManifestSchema.parse({
          ...base,
          sidecar: { protocol: 'mcp-stdio', binaries: { linux: binary } },
        }),
      ).toThrow();
    }

    const record = makeRecord('/tmp/not-a-plugin', true);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
    });
    for (const binary of ['../escape', '/usr/bin/node', 'C:/windows/system32']) {
      const tampered = {
        ...record,
        manifest: {
          ...record.manifest,
          sidecar: { ...record.manifest.sidecar!, binaries: { linux: binary } },
        },
      };
      await expect(provider.toolsFor(tampered)).rejects.toThrow('SIDECAR_INVALID_PATH');
    }

    // A package that ships only another platform cannot start on this host.
    const darwinOnly = PluginManifestSchema.parse({
      ...rawManifest(),
      sidecar: { protocol: 'mcp-stdio', binaries: { darwin: 'bin/sidecar' } },
    });
    await expect(provider.toolsFor({ ...record, manifest: darwinOnly })).rejects.toThrow(
      'SIDECAR_UNSUPPORTED_PLATFORM',
    );
  });

  it('rejects a duplicate provider for the same plugin id', () => {
    const providers = new PluginLocalToolProviderRegistry();
    const provider = { toolsFor: async () => [] };
    providers.register(PLUGIN_ID, provider);
    expect(() => providers.register(PLUGIN_ID, provider)).toThrow('DUPLICATE_PROVIDER');
  });
});
