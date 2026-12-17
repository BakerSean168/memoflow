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
      exports: [
        'plugin.fixture.sidecar.echo',
        'plugin.fixture.sidecar.crash',
        'plugin.fixture.sidecar.slow',
      ],
    },
    context: { datasets: [] },
    contributes: {},
  };
}

function manifest(
  withSidecar: boolean,
  handshakeTimeoutMs = 5_000,
  callTimeoutMs?: number,
): PluginManifest {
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
            ...(callTimeoutMs === undefined ? {} : { callTimeoutMs }),
          },
        }
      : {}),
  });
}

function makeRecord(
  codeDirectory: string,
  withSidecar: boolean,
  handshakeTimeoutMs?: number,
  callTimeoutMs?: number,
): PluginInstallation {
  return {
    manifest: manifest(withSidecar, handshakeTimeoutMs, callTimeoutMs),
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

interface RecordedEnv {
  dataDir: string | null;
  assetsDir: string | null;
  sentinel: string | null;
}

async function readEnv(codeDirectory: string): Promise<RecordedEnv> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return JSON.parse(await fs.readFile(join(codeDirectory, 'sidecar.env.json'), 'utf8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error('sidecar did not record its environment');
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

async function waitForPidChange(codeDirectory: string, previous: number): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const pid = await readPid(codeDirectory);
    if (pid !== previous) return pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('sidecar was not restarted');
}

/** Retries a call until the restarted session answers, so the test does not race the handshake. */
async function waitForEcho(
  echo: { execute(input: unknown, signal: AbortSignal): Promise<unknown> },
  value: string,
  timeoutMs = 6_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await echo.execute({ value }, new AbortController().signal);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('sidecar never recovered');
}

function toolsByName<T extends { name: string }>(tools: readonly T[], suffix: string): T {
  const tool = tools.find((candidate) => candidate.name === `plugin.${PLUGIN_ID}.${suffix}`);
  if (!tool) throw new Error(`missing fixture tool ${suffix}`);
  return tool;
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
      expect(tools.list()).toEqual([
        'plugin_fixture_sidecar_echo',
        'plugin_fixture_sidecar_crash',
        'plugin_fixture_sidecar_slow',
      ]);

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

  it('passes the profile-private data and asset directories and inherits the host env', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const pluginDataRoot = join(root, 'data');
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot,
    });
    process.env.MEMOFLOW_FIXTURE_SENTINEL = 'inherited-from-host';
    try {
      await provider.toolsFor(record);
      const env = await readEnv(codeDirectory);
      expect(env.dataDir).toBe(join(pluginDataRoot, PLUGIN_ID));
      expect(env.assetsDir).toBe(join(pluginDataRoot, PLUGIN_ID, 'assets'));
      // A sentinel proves the child inherits the host environment, not only the two paths.
      expect(env.sentinel).toBe('inherited-from-host');
    } finally {
      delete process.env.MEMOFLOW_FIXTURE_SENTINEL;
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('restricts the environment allowlist for memory-contribution sidecars', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    // A package-local memory sidecar must not inherit host credentials; only
    // the allowlisted system variables plus the profile paths are passed.
    record.manifest = PluginManifestSchema.parse({
      ...rawManifest(),
      capabilities: {
        imports: [],
        exports: [
          'plugin.fixture.sidecar.echo',
          'plugin.fixture.sidecar.crash',
          'plugin.fixture.sidecar.slow',
          'plugin.fixture.sidecar.memory.search',
        ],
      },
      contributes: {
        memory: [
          {
            id: 'fixture.sidecar.memory',
            contractVersion: 1,
            displayName: 'Fixture memory',
            visibility: 'host',
            operations: { search: { export: 'plugin.fixture.sidecar.memory.search' } },
          },
        ],
      },
      sidecar: {
        protocol: 'mcp-stdio',
        binaries: {
          linux: 'bin/sidecar.mjs',
          darwin: 'bin/sidecar.mjs',
          win32: 'bin/sidecar.mjs',
        },
        handshakeTimeoutMs: 5_000,
      },
    });
    const pluginDataRoot = join(root, 'data');
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot,
    });
    process.env.MEMOFLOW_FIXTURE_SENTINEL = 'must-not-leak';
    try {
      await provider.toolsFor(record);
      const env = await readEnv(codeDirectory);
      expect(env.dataDir).toBe(join(pluginDataRoot, PLUGIN_ID));
      expect(env.assetsDir).toBe(join(pluginDataRoot, PLUGIN_ID, 'assets'));
      expect(env.sentinel).toBeNull();
    } finally {
      delete process.env.MEMOFLOW_FIXTURE_SENTINEL;
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stages package assets into the profile assets directory before spawn', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const anatomy = join(codeDirectory, 'assets', 'anatomy');
    await fs.mkdir(anatomy, { recursive: true });
    await fs.writeFile(join(anatomy, 'z-anatomy-muscles-v1.glb'), Buffer.from('fake-glb'));
    await fs.writeFile(join(anatomy, 'ATTRIBUTION.txt'), 'CC BY-SA');
    const record = makeRecord(codeDirectory, true);
    const pluginDataRoot = join(root, 'data');
    const assetsDir = join(pluginDataRoot, PLUGIN_ID, 'assets');
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot,
    });
    try {
      await provider.toolsFor(record);
      // The package `assets/` subtree mirrors into the profile-private directory.
      await expect(
        fs.readFile(join(assetsDir, 'anatomy', 'z-anatomy-muscles-v1.glb'), 'utf8'),
      ).resolves.toBe('fake-glb');
      await expect(
        fs.readFile(join(assetsDir, 'anatomy', 'ATTRIBUTION.txt'), 'utf8'),
      ).resolves.toBe('CC BY-SA');
      // The package remains the read-only source.
      await expect(fs.readFile(join(anatomy, 'ATTRIBUTION.txt'), 'utf8')).resolves.toBe('CC BY-SA');
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('starts with an empty assets directory when the package ships no assets', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const pluginDataRoot = join(root, 'data');
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot,
    });
    try {
      await expect(provider.toolsFor(record)).resolves.toHaveLength(3);
      const assetsDir = join(pluginDataRoot, PLUGIN_ID, 'assets');
      expect((await fs.stat(assetsDir)).isDirectory()).toBe(true);
      expect(await fs.readdir(assetsDir)).toEqual([]);
    } finally {
      await provider.dispose?.();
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

  it('closes a connection that is still handshaking when the plugin is stopped', async () => {
    const { root, codeDirectory } = await prepare(SILENT);
    const record = makeRecord(codeDirectory, true, 10_000);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      // The start is still waiting on the handshake when the disable lands.
      const starting = provider.toolsFor(record);
      const pid = await readPid(codeDirectory);
      await provider.dispose?.();
      // The late connection is closed instead of being published as a session,
      // and the waiting start fails rather than resolving with its tools.
      await waitDead(pid);
      await expect(starting).rejects.toThrow('SIDECAR_UNAVAILABLE');
      // A repeated release stays a no-op instead of throwing or reviving it.
      await expect(provider.dispose?.()).resolves.toBeUndefined();
      expect(await readPid(codeDirectory)).toBe(pid);
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);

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
      // No stale output while the restart window is open: the dead kernel
      // cannot answer a later call, so it fails instead of replaying.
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
      pluginDataRoot: join(root, 'data'),
    });
    try {
      const tools = await provider.toolsFor(record);
      expect(tools).toHaveLength(3);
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

  it('uses the declared call timeout as the tool budget', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true, 5_000, 5_000);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      expect(record.manifest.sidecar?.callTimeoutMs).toBe(5_000);
      const tools = await provider.toolsFor(record);
      expect(tools.map((tool) => tool.timeoutMs)).toEqual([5_000, 5_000, 5_000]);
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the 30s default when the manifest omits a call timeout', async () => {
    const base = rawManifest();
    const defaulted = PluginManifestSchema.parse({
      ...base,
      sidecar: { protocol: 'mcp-stdio', binaries: { linux: 'bin/sidecar.mjs' } },
    });
    expect(defaulted.sidecar?.callTimeoutMs).toBe(30_000);
    expect(defaulted.sidecar?.handshakeTimeoutMs).toBe(10_000);

    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      const tools = await provider.toolsFor(record);
      expect(tools.map((tool) => tool.timeoutMs)).toEqual([30_000, 30_000, 30_000]);
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails a call once the declared call timeout elapses', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true, 5_000, 300);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      const slow = toolsByName(await provider.toolsFor(record), 'slow');
      expect(slow.timeoutMs).toBe(300);
      const started = Date.now();
      await expect(slow.execute({ ms: 3_000 }, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(2_500);
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a call timeout outside 1..120000 at the manifest layer', () => {
    const base = rawManifest();
    for (const callTimeoutMs of [0, -1, 120_001, 1.5]) {
      expect(() =>
        PluginManifestSchema.parse({
          ...base,
          sidecar: {
            protocol: 'mcp-stdio',
            binaries: { linux: 'bin/sidecar.mjs' },
            callTimeoutMs,
          },
        }),
      ).toThrow();
    }
    for (const callTimeoutMs of [1, 120_000]) {
      expect(
        PluginManifestSchema.parse({
          ...base,
          sidecar: {
            protocol: 'mcp-stdio',
            binaries: { linux: 'bin/sidecar.mjs' },
            callTimeoutMs,
          },
        }).sidecar?.callTimeoutMs,
      ).toBe(callTimeoutMs);
    }
  });

  it('restarts a crashed sidecar in place and answers from the new process', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const pluginDataRoot = join(root, 'data');
    const anatomy = join(codeDirectory, 'assets', 'anatomy');
    await fs.mkdir(anatomy, { recursive: true });
    await fs.writeFile(join(anatomy, 'z-anatomy-muscles-v1.glb'), 'restart-glb');
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot,
    });
    try {
      const tools = await provider.toolsFor(record);
      const echo = toolsByName(tools, 'echo');
      const crash = toolsByName(tools, 'crash');
      const firstPid = await readPid(codeDirectory);

      await expect(crash.execute({}, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
      // The restart window fails calls immediately instead of queueing them.
      const during = Date.now();
      await expect(
        echo.execute({ value: 'during-restart' }, new AbortController().signal),
      ).rejects.toThrow('SIDECAR_UNAVAILABLE');
      expect(Date.now() - during).toBeLessThan(400);

      const fresh = await waitForEcho(echo, 'fresh');
      expect(fresh).toEqual({ echo: 'fresh' });
      const restartedPid = await waitForPidChange(codeDirectory, firstPid);
      expect(restartedPid).not.toBe(firstPid);

      // The in-place restart path builds the same env and re-stages the package
      // assets, so the replacement kernel keeps its profile-private directories.
      const env = await readEnv(codeDirectory);
      expect(env.dataDir).toBe(join(pluginDataRoot, PLUGIN_ID));
      expect(env.assetsDir).toBe(join(pluginDataRoot, PLUGIN_ID, 'assets'));
      await expect(
        fs.readFile(
          join(pluginDataRoot, PLUGIN_ID, 'assets', 'anatomy', 'z-anatomy-muscles-v1.glb'),
          'utf8',
        ),
      ).resolves.toBe('restart-glb');

      await provider.dispose?.();
      await waitDead(restartedPid);
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stops restarting after three attempts and recovers only on the next enable', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      let tools = await provider.toolsFor(record);
      let echo = toolsByName(tools, 'echo');
      const crash = toolsByName(tools, 'crash');
      let pid = await readPid(codeDirectory);

      for (let round = 0; round < 3; round++) {
        await expect(crash.execute({}, new AbortController().signal)).rejects.toThrow(
          'SIDECAR_UNAVAILABLE',
        );
        await expect(waitForEcho(echo, `round-${round}`)).resolves.toEqual({
          echo: `round-${round}`,
        });
        pid = await waitForPidChange(codeDirectory, pid);
      }

      // Fourth crash spends nothing: the budget is gone and the session stays dead.
      await expect(crash.execute({}, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(await readPid(codeDirectory)).toBe(pid);
      await expect(
        echo.execute({ value: 'exhausted' }, new AbortController().signal),
      ).rejects.toThrow('SIDECAR_UNAVAILABLE');

      // The next enable bumps the generation and starts a fresh session.
      record.generation += 1;
      tools = await provider.toolsFor(record);
      echo = toolsByName(tools, 'echo');
      await expect(waitForEcho(echo, 'recovered')).resolves.toEqual({ echo: 'recovered' });
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('cancels a pending restart on dispose without leaving an orphan', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    const provider = createSidecarToolProvider({
      currentGeneration: () => record.generation,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      const tools = await provider.toolsFor(record);
      const echo = toolsByName(tools, 'echo');
      const crash = toolsByName(tools, 'crash');
      const pid = await readPid(codeDirectory);

      await expect(crash.execute({}, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
      // Dispose lands inside the first backoff window, before any respawn.
      await provider.dispose?.();
      await waitDead(pid);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      // No restart overwrote the pid record, so no process was revived.
      expect(await readPid(codeDirectory)).toBe(pid);
      await expect(echo.execute({ value: 'late' }, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
    } finally {
      await provider.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not restart a session whose generation is no longer live', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    const record = makeRecord(codeDirectory, true);
    let liveGeneration = record.generation;
    const provider = createSidecarToolProvider({
      currentGeneration: () => liveGeneration,
      platform: 'linux',
      pluginDataRoot: join(root, 'data'),
    });
    try {
      const tools = await provider.toolsFor(record);
      const echo = toolsByName(tools, 'echo');
      const crash = toolsByName(tools, 'crash');
      const pid = await readPid(codeDirectory);

      await expect(crash.execute({}, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
      // A disable/uninstall bumps the generation before the backoff fires.
      liveGeneration += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(await readPid(codeDirectory)).toBe(pid);
      await expect(echo.execute({ value: 'stale' }, new AbortController().signal)).rejects.toThrow(
        'SIDECAR_UNAVAILABLE',
      );
    } finally {
      await provider.dispose?.();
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
      pluginDataRoot: '/tmp/memoflow-not-a-plugin-data',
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

  it('maps kernel tool names to declared exports through the package adapter', async () => {
    const { root, codeDirectory } = await prepare(FIXTURE);
    try {
      const mapped = PluginManifestSchema.parse({
        ...rawManifest(),
        capabilities: {
          imports: [],
          exports: [
            'plugin.fixture.sidecar.renamed',
            'plugin.fixture.sidecar.crash',
            'plugin.fixture.sidecar.slow',
          ],
        },
        sidecar: {
          protocol: 'mcp-stdio',
          binaries: {
            linux: 'bin/sidecar.mjs',
            darwin: 'bin/sidecar.mjs',
            win32: 'bin/sidecar.mjs',
          },
          handshakeTimeoutMs: 5_000,
        },
      });
      await fs.mkdir(join(codeDirectory, 'mcp'), { recursive: true });
      await fs.writeFile(
        join(codeDirectory, 'mcp', 'adapter.json'),
        JSON.stringify({
          transport: 'stdio',
          tools: {
            'plugin.fixture.sidecar.renamed': 'echo',
            'plugin.fixture.sidecar.crash': 'crash',
            'plugin.fixture.sidecar.slow': 'slow',
          },
        }),
      );
      const provider = createSidecarToolProvider({
        currentGeneration: () => 1,
        pluginDataRoot: join(root, 'data'),
      });
      const record = {
        manifest: mapped,
        repository: 'https://github.com/fixture/sidecar',
        codeDirectory,
        state: 'installed' as const,
        generation: 1,
      };
      const tools = await provider.toolsFor(record);
      try {
        expect(tools.map((tool) => tool.name)).toEqual([
          'plugin.fixture.sidecar.renamed',
          'plugin.fixture.sidecar.crash',
          'plugin.fixture.sidecar.slow',
        ]);
        await expect(
          tools[0]!.execute({ value: 'mapped' }, new AbortController().signal),
        ).resolves.toEqual({ echo: 'mapped' });

        const registry = new PluginToolRegistry();
        registry.register(mapped, 1, () => 1, tools);
        expect(registry.list()).toEqual([
          'plugin_fixture_sidecar_renamed',
          'plugin_fixture_sidecar_crash',
          'plugin_fixture_sidecar_slow',
        ]);
      } finally {
        await provider.dispose?.(record);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a duplicate provider for the same plugin id', () => {
    const providers = new PluginLocalToolProviderRegistry();
    const provider = { toolsFor: async () => [] };
    providers.register(PLUGIN_ID, provider);
    expect(() => providers.register(PLUGIN_ID, provider)).toThrow('DUPLICATE_PROVIDER');
  });
});
