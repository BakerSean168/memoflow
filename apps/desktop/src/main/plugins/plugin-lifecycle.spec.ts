import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
import { createPluginElectronModule } from './plugin.electron-module';
import { createPluginManagementService } from './plugin-management';
import { PluginInstaller } from './plugin-installer';
import { PluginRegistry } from './plugin-registry';
import { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import { PluginToolRegistry } from './plugin-tool-registry';

function demoManifest(): PluginManifest {
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: 'demo.body',
    version: '1.0.0',
    publisher: { id: 'demo' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html', 'context/schema.json'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: {
      imports: ['memoflow.task.propose', 'memoflow.goal.read:selected'],
      exports: ['plugin.demo.body.summary'],
    },
    context: {
      datasets: [
        {
          id: 'demo.summary',
          schemaVersion: 1,
          objectTypes: ['metric'],
          layers: ['daily'],
          retention: {},
          sensitivity: 'private',
          writePolicy: 'user_confirmed',
        },
      ],
    },
    contributes: {
      pages: [
        { id: 'body', title: 'Body', path: '/plugins/demo.body/body', view: 'main' },
        { id: 'unrouted' },
      ],
    },
  });
}

function demoManifestForSource(source: string): PluginManifest {
  const main = demoManifest();
  if (source.includes('body')) return main;
  return {
    ...main,
    id: 'demo.other',
    context: {
      datasets: main.context.datasets.map((dataset) => ({ ...dataset, id: 'demo.other.summary' })),
    },
  };
}

function memoryDb() {
  const rows: Array<{ id: string; metadata: string }> = [];
  const grants: Array<{ plugin_id: string; metadata: string }> = [];
  const datasets: Array<{ id: string; plugin_id: string; metadata: string }> = [];
  const db = {
    rows,
    grants,
    datasets,
    getAll: async <T>(sql: string) =>
      (sql.includes('plugin_grants')
        ? grants.slice()
        : sql.includes('plugin_datasets')
          ? datasets.slice()
          : rows.slice()) as T[],
    execute: vi.fn(async (sql: string, args: unknown[]) => {
      if (sql.includes('INSERT OR REPLACE INTO plugin_installations')) {
        const id = String(args[0]);
        const metadata = String(args[1]);
        const existing = rows.findIndex((row) => row.id === id);
        if (existing >= 0) rows[existing] = { id, metadata };
        else rows.push({ id, metadata });
      }
      if (sql.includes('DELETE FROM plugin_installations')) {
        const id = String(args[0]);
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
      }
      if (sql.includes('INSERT OR REPLACE INTO plugin_grants')) {
        const pluginId = String(args[1]);
        const metadata = String(args[2]);
        const existing = grants.findIndex((row) => row.plugin_id === pluginId);
        if (existing >= 0) grants[existing] = { plugin_id: pluginId, metadata };
        else grants.push({ plugin_id: pluginId, metadata });
      }
      if (sql.includes('INSERT OR REPLACE INTO plugin_datasets')) {
        const id = String(args[0]);
        const existing = datasets.findIndex((row) => row.id === id);
        const row = { id, plugin_id: String(args[1]), metadata: String(args[2]) };
        if (existing >= 0) datasets[existing] = row;
        else datasets.push(row);
      }
      if (sql.includes('DELETE FROM plugin_datasets')) {
        const pluginId = String(args[0]);
        const keep = new Set(args.slice(1).map(String));
        for (let index = datasets.length - 1; index >= 0; index--)
          if (datasets[index]!.plugin_id === pluginId && !keep.has(datasets[index]!.id))
            datasets.splice(index, 1);
      }
      if (sql.includes('DELETE FROM plugin_grants')) {
        const pluginId = String(args[0]);
        const index = grants.findIndex((row) => row.plugin_id === pluginId);
        if (index >= 0) grants.splice(index, 1);
      }
      return {};
    }),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

type FakePackage = {
  manifest: PluginManifest;
  repository: string;
  tag?: string;
};

/**
 * Mirrors the split installer contract: stage extracts to a private directory,
 * commit publishes only after the supervisor's identity/version checks.
 */
function fakeInstaller(
  resolvePackage: (source: string) => FakePackage,
  onStage?: (source: string) => Promise<void> | void,
) {
  return {
    stage: vi.fn(async (source: string) => {
      await onStage?.(source);
      const pkg = resolvePackage(source);
      return {
        ...pkg,
        tag: pkg.tag ?? pkg.manifest.version,
        stagingDirectory: `/staging/${pkg.manifest.id}/${pkg.manifest.version}`,
      };
    }),
    commit: vi.fn(
      async (staged: { manifest: PluginManifest; repository: string; tag: string }) => ({
        manifest: staged.manifest,
        repository: staged.repository,
        tag: staged.tag,
        codeDirectory: `/code/${staged.manifest.id}/${staged.manifest.version}`,
      }),
    ),
    discard: vi.fn(async () => {}),
  };
}

function demoPackage(overrides: Partial<FakePackage> = {}): FakePackage {
  return {
    manifest: demoManifest(),
    repository: 'https://github.com/demo/body',
    ...overrides,
  };
}

describe('plugin five-state lifecycle', () => {
  it('walks not_installed -> installed -> enabling -> enabled -> disabled and re-enables', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    const tools = new PluginToolRegistry();
    const observed: string[] = [];
    const dispose = vi.fn(async () => {});
    const host = {
      start: async (installation: { state: string }) => {
        observed.push(installation.state);
        return { tools: [], dispose };
      },
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const installer = fakeInstaller(() => demoPackage());
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      installer as never,
      host as never,
    );

    expect(registry.installations.has('demo.body')).toBe(false); // not_installed
    const installed = await supervisor.install('demo/body@1.0.0');
    expect(installed.state).toBe('installed');
    expect(registry.installations.get('demo.body')?.state).toBe('installed');

    await supervisor.enable('demo.body');
    expect(observed).toEqual(['enabling']);
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');

    await supervisor.disable('demo.body');
    expect(dispose).toHaveBeenCalledOnce();
    expect(registry.installations.get('demo.body')?.state).toBe('disabled');
    expect(host.removeCode).not.toHaveBeenCalled();
    expect(host.deleteData).not.toHaveBeenCalled();

    await supervisor.enable('demo.body');
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');

    await supervisor.uninstall('demo.body');
    expect(host.removeCode).toHaveBeenCalledOnce();
    expect(registry.installations.has('demo.body')).toBe(false);
  });

  it('invalidates a stopped runtime and truly restarts after a failed disable write recovers', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    const tools = new PluginToolRegistry();
    const dispose = vi.fn(async () => {});
    const host = {
      start: vi.fn(async () => ({ tools: [], dispose })),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      fakeInstaller(() => demoPackage()) as never,
      host as never,
    );
    await supervisor.install('demo/body@1.0.0');
    await supervisor.enable('demo.body');
    expect(host.start).toHaveBeenCalledTimes(1);
    const enabled = registry.installations.get('demo.body')!;

    // The single `disabled` write fails, but the runtime handle has already
    // been released, so the record must not keep claiming `enabled`.
    vi.spyOn(registry, 'save').mockRejectedValueOnce(new Error('DB_WRITE_FAILED'));
    await expect(supervisor.disable('demo.body')).rejects.toThrow('DB_WRITE_FAILED');

    const afterFailure = registry.installations.get('demo.body')!;
    expect(afterFailure).toMatchObject({ state: 'disabled', desiredEnabled: false });
    // The effective generation advances even though persistence failed, so the
    // retired handle and its tools can never match again.
    expect(afterFailure.generation).toBeGreaterThan(enabled.generation);
    expect(tools.list()).toEqual([]);
    expect(dispose).toHaveBeenCalledOnce();

    // The last persisted snapshot still carries the pre-stop intent, so a
    // reload remains recoverable.
    const persisted = JSON.parse(db.rows.find((row) => row.id === 'demo.body')!.metadata);
    expect(persisted).toMatchObject({ state: 'enabled', desiredEnabled: true });

    // Database recovered: enabling must start a fresh runtime, not fast-return
    // on the stale `enabled` snapshot.
    await supervisor.enable('demo.body');
    expect(host.start).toHaveBeenCalledTimes(2);
    expect(registry.installations.get('demo.body')).toMatchObject({ state: 'enabled' });

    // A normal disable/enable cycle still restarts as before.
    await supervisor.disable('demo.body');
    expect(registry.installations.get('demo.body')?.state).toBe('disabled');
    await supervisor.enable('demo.body');
    expect(host.start).toHaveBeenCalledTimes(3);
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');
  });

  it('restores opted-in plugins with a fresh generation and preserves never-enabled installs', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    await registry.save({
      manifest: demoManifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'enabled',
      generation: 2,
    });
    await registry.save({
      manifest: { ...demoManifest(), id: 'demo.other' },
      repository: 'https://github.com/demo/other',
      codeDirectory: '/code/demo.other/1.0.0',
      state: 'installed',
      generation: 3,
    });

    const reopened = new PluginRegistry(db as never);
    await reopened.load();
    expect(reopened.installations.get('demo.body')).toMatchObject({
      state: 'disabled',
      desiredEnabled: true,
      generation: 3,
    });
    expect(reopened.installations.get('demo.other')).toMatchObject({
      state: 'installed',
      generation: 4,
    });
    const host = {
      start: vi.fn(async () => ({ tools: [], dispose: vi.fn(async () => {}) })),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const supervisor = new PluginRuntimeSupervisor(
      reopened,
      new PluginToolRegistry(),
      {} as never,
      host as never,
    );
    await supervisor.restoreEnabled();
    expect(host.start).toHaveBeenCalledOnce();
    expect(reopened.installations.get('demo.body')).toMatchObject({
      state: 'enabled',
      desiredEnabled: true,
      generation: 4,
    });
    await supervisor.destroy();
    expect(reopened.installations.get('demo.body')).toMatchObject({
      state: 'disabled',
      desiredEnabled: true,
    });
    const next = new PluginRegistry(db as never);
    await next.load();
    const nextSupervisor = new PluginRuntimeSupervisor(
      next,
      new PluginToolRegistry(),
      {} as never,
      host as never,
    );
    await nextSupervisor.restoreEnabled();
    expect(host.start).toHaveBeenCalledTimes(2);
    await nextSupervisor.disable('demo.body');
    expect(next.installations.get('demo.body')).toMatchObject({
      state: 'disabled',
      desiredEnabled: false,
    });
    await nextSupervisor.restoreEnabled();
    expect(host.start).toHaveBeenCalledTimes(2);
  });

  it('retains a failed restore preference without blocking a healthy plugin', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    for (const id of ['demo.body', 'demo.other']) {
      await registry.save({
        manifest: { ...demoManifest(), id },
        repository: `demo/${id}`,
        codeDirectory: `/code/${id}`,
        state: 'disabled',
        generation: 1,
        desiredEnabled: true,
      });
    }
    const host = {
      start: vi.fn(async (record) => {
        if (record.manifest.id === 'demo.body') throw new Error('handshake failed');
        return { tools: [], dispose: async () => {} };
      }),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      {} as never,
      host as never,
    );
    await supervisor.restoreEnabled();
    expect(registry.installations.get('demo.body')).toMatchObject({
      state: 'disabled',
      desiredEnabled: true,
      startFailed: true,
    });
    expect(registry.installations.get('demo.other')).toMatchObject({
      state: 'enabled',
      desiredEnabled: true,
    });
    await supervisor.disable('demo.body');
    expect(registry.installations.get('demo.body')).toMatchObject({
      desiredEnabled: false,
      startFailed: false,
    });
  });

  it('rejects enable while another transition owns the plugin', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = {
      start: async () => {
        await gate;
        return { tools: [], dispose: async () => {} };
      },
      removeCode: async () => {},
      deleteData: async () => {},
      setSourceDisabled: async () => {},
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      fakeInstaller(() => demoPackage()) as never,
      host as never,
    );
    await supervisor.install('demo/body@1.0.0');
    const pending = supervisor.enable('demo.body');
    await expect(supervisor.enable('demo.body')).rejects.toThrow('CONFLICT');
    release();
    await pending;
  });

  it('releases exactly one generation per enable across repeated cycles and never doubles on a repeated disable', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const tools = new PluginToolRegistry();
    const dispose = vi.fn(async () => {});
    const host = {
      start: vi.fn(async () => ({ tools: [], dispose })),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      fakeInstaller(() => demoPackage()) as never,
      host as never,
    );
    await supervisor.install('demo/body@1.0.0');
    for (let cycle = 1; cycle <= 3; cycle++) {
      await supervisor.enable('demo.body');
      expect(supervisor.lifecycleCounts('demo.body')).toEqual({
        started: cycle,
        released: cycle - 1,
      });
      await supervisor.disable('demo.body');
      expect(host.start).toHaveBeenCalledTimes(cycle);
      expect(dispose).toHaveBeenCalledTimes(cycle);
      expect(supervisor.lifecycleCounts('demo.body')).toEqual({
        started: cycle,
        released: cycle,
      });
    }
    // A repeated disable of an already-disabled plugin is a state no-op: it
    // must not release the generation a second time.
    await supervisor.disable('demo.body');
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(tools.list()).toEqual([]);
    // Uninstall after disable keeps the accounting balanced and drops code.
    await supervisor.uninstall('demo.body');
    expect(host.removeCode).toHaveBeenCalledOnce();
    expect(supervisor.lifecycleCounts('demo.body')).toEqual({ started: 3, released: 3 });
  });

  it('keeps other plugins running when one runtime handle fails to release', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const tools = new PluginToolRegistry();
    const healthyDispose = vi.fn(async () => {});
    const brokenDispose = vi.fn(async () => {
      throw new Error('HANDLE_RELEASE_FAILED');
    });
    const host = {
      start: vi.fn(async (record: { manifest: { id: string } }) => ({
        tools: [],
        dispose: record.manifest.id === 'demo.body' ? brokenDispose : healthyDispose,
      })),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const installer = fakeInstaller((source) =>
      demoPackage({
        manifest: demoManifestForSource(source),
        repository: 'https://github.com/' + source,
      }),
    );
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      installer as never,
      host as never,
    );
    await supervisor.install('demo/body');
    await supervisor.install('demo/other');
    await supervisor.enable('demo.body');
    await supervisor.enable('demo.other');

    // A release failure is contained: the retired generation still loses its
    // tools, the record still leaves `enabled`, and the other plugin stays up.
    await supervisor.disable('demo.body');
    expect(brokenDispose).toHaveBeenCalledOnce();
    expect(registry.installations.get('demo.body')).toMatchObject({ state: 'disabled' });
    expect(healthyDispose).not.toHaveBeenCalled();
    expect(registry.installations.get('demo.other')).toMatchObject({ state: 'enabled' });
    expect(tools.list().some((name) => name.includes('demo_body'))).toBe(false);

    // Shutdown is per plugin: the failing one cannot abort the healthy one.
    await supervisor.destroy();
    expect(healthyDispose).toHaveBeenCalledOnce();
    expect(registry.installations.get('demo.other')).toMatchObject({
      state: 'disabled',
      desiredEnabled: true,
    });
    expect(tools.list()).toEqual([]);
  });

  it('releases a partially started generation before the rollback record lands', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const tools = new PluginToolRegistry();
    const startedDispose = vi.fn(async () => {});
    const host = {
      start: vi.fn(async () => ({ tools: [], dispose: startedDispose })),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      // A host that cannot clear the source-disabled flag fails the enable
      // after the handle exists: the half-started generation must be released.
      setSourceDisabled: vi.fn(async () => {
        throw new Error('SOURCE_FLAG_FAILED');
      }),
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      fakeInstaller(() => demoPackage()) as never,
      host as never,
    );
    await supervisor.install('demo/body@1.0.0');
    await expect(supervisor.enable('demo.body')).rejects.toThrow('SOURCE_FLAG_FAILED');
    expect(startedDispose).toHaveBeenCalledOnce();
    expect(tools.list()).toEqual([]);
    expect(registry.installations.get('demo.body')).toMatchObject({
      state: 'installed',
      // The user intent survives a failed start so a restore can retry it.
      desiredEnabled: true,
      startFailed: true,
    });
    // A released partial generation must not be double-counted as running.
    expect(supervisor.lifecycleCounts('demo.body')).toEqual({ started: 0, released: 0 });

    host.setSourceDisabled.mockImplementation(async () => {});
    await supervisor.enable('demo.body');
    expect(registry.installations.get('demo.body')).toMatchObject({ state: 'enabled' });
    expect(supervisor.lifecycleCounts('demo.body')).toEqual({ started: 1, released: 0 });
  });
});

function fakePorts() {
  const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
  const ports = {
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    ipc: {
      handle: (channel: string, listener: (event: unknown, payload: unknown) => unknown) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
      send: vi.fn(),
    },
  };
  return { ports, handlers };
}

async function setupManagement() {
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const supervisor = new PluginRuntimeSupervisor(
    registry,
    new PluginToolRegistry(),
    fakeInstaller(() => demoPackage()) as never,
    {
      start: async () => ({ tools: [], dispose: async () => {} }),
      removeCode: async () => {},
      deleteData: async () => {},
      setSourceDisabled: async () => {},
    } as never,
  );
  await supervisor.install('demo/body@1.0.0');
  const management = createPluginManagementService({ registry, supervisor });
  const { ports, handlers } = fakePorts();
  const module = createPluginElectronModule(supervisor, {
    runtime: { attach: vi.fn(), detach: vi.fn() } as never,
    ports: ports as never,
    management,
  });
  await module.register();
  return { db, registry, supervisor, handlers, ports };
}

type ManagementListBody = {
  ok: boolean;
  plugins: Array<{
    id: string;
    state: string;
    grants: { imports: string[]; exports: string[] };
    pageEntries?: Array<{ id: string; title: string; path: string | null }>;
  }>;
};

describe('plugin grants persistence', () => {
  it('retains installation identity through updates and restarts but rotates it on reinstall', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    await registry.save({
      manifest: demoManifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 1,
    });
    const original = registry.installations.get('demo.body')!;
    expect(original.installationId).toBeTruthy();
    await registry.save({ ...original, generation: 2 });
    const reopened = new PluginRegistry(db as never);
    await reopened.load();
    expect(reopened.installations.get('demo.body')?.installationId).toBe(original.installationId);
    await reopened.remove('demo.body');
    await reopened.save(original);
    const fresh = reopened.installations.get('demo.body')!;
    expect(fresh.installationId).toBeTruthy();
    expect(fresh.installationId).not.toBe(original.installationId);
  });

  it('defaults to the declared set, stores an explicit subset and deletes it on uninstall', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    await registry.save({
      manifest: demoManifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 1,
    });

    expect(registry.grantSetFor('demo.body')).toEqual({
      imports: ['memoflow.task.propose', 'memoflow.goal.read:selected'],
      exports: ['plugin.demo.body.summary'],
    });

    await registry.saveGrants('demo.body', {
      imports: ['memoflow.task.propose'],
      exports: [],
    });
    expect(registry.grantedImports('demo.body')).toEqual(new Set(['memoflow.task.propose']));
    expect(registry.grantedExports('demo.body')).toEqual(new Set());
    expect(db.grants).toHaveLength(1);
    expect(JSON.parse(db.grants[0]!.metadata)).toEqual({
      imports: ['memoflow.task.propose'],
      exports: [],
    });

    // A fresh load keeps the explicit subset instead of resetting to the declaration.
    const reopened = new PluginRegistry(db as never);
    await reopened.load();
    expect(reopened.grantSetFor('demo.body')).toEqual({
      imports: ['memoflow.task.propose'],
      exports: [],
    });

    // Selecting the full declaration removes the row instead of snapshotting it.
    await registry.saveGrants('demo.body', {
      imports: ['memoflow.task.propose', 'memoflow.goal.read:selected'],
      exports: ['plugin.demo.body.summary'],
    });
    expect(db.grants).toHaveLength(0);
    expect(registry.grants.has('demo.body')).toBe(false);

    await expect(
      registry.saveGrants('demo.body', { imports: ['memoflow.unknown'], exports: [] }),
    ).rejects.toThrow('GRANT_NOT_DECLARED');

    await registry.saveGrants('demo.body', { imports: [], exports: [] });
    expect(db.grants).toHaveLength(1);
    await registry.remove('demo.body');
    expect(db.grants).toHaveLength(0);
    expect(registry.grants.has('demo.body')).toBe(false);
  });
});

describe('plugin management IPC', () => {
  it('round-trips list, enable, disable and uninstall with closed error codes', async () => {
    const { handlers, ports } = await setupManagement();

    const list = (await handlers.get(PluginChannels.MANAGEMENT_LIST)!(
      {},
      {},
    )) as ManagementListBody;
    expect(list.ok).toBe(true);
    expect(list.plugins).toMatchObject([
      {
        id: 'demo.body',
        state: 'installed',
        grants: {
          imports: ['memoflow.task.propose', 'memoflow.goal.read:selected'],
          exports: ['plugin.demo.body.summary'],
        },
      },
    ]);
    // Page contributions stay structured so the shell can label and route them.
    expect(list.plugins[0]?.pageEntries).toEqual([
      { id: 'body', title: 'Body', path: '/plugins/demo.body/body' },
      { id: 'unrouted', title: 'unrouted', path: null },
    ]);

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_ENABLE)!({}, { pluginId: 'demo.body' }),
    ).toEqual({ ok: true });
    const enabled = (await handlers.get(PluginChannels.MANAGEMENT_LIST)!(
      {},
      {},
    )) as ManagementListBody;
    expect(enabled.plugins[0]?.state).toBe('enabled');
    expect(ports.ipc.send).toHaveBeenCalledWith(PluginChannels.MANAGEMENT_CHANGED, {});

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_DISABLE)!({}, { pluginId: 'demo.body' }),
    ).toEqual({ ok: true });
    const disabled = (await handlers.get(PluginChannels.MANAGEMENT_LIST)!(
      {},
      {},
    )) as ManagementListBody;
    expect(disabled.plugins[0]?.state).toBe('disabled');

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_UNINSTALL)!({}, { pluginId: 'demo.body' }),
    ).toEqual({ ok: true });
    const empty = (await handlers.get(PluginChannels.MANAGEMENT_LIST)!(
      {},
      {},
    )) as ManagementListBody;
    expect(empty.plugins).toEqual([]);

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_ENABLE)!({}, { pluginId: 'demo.body' }),
    ).toMatchObject({ ok: false, error: { code: 'NOT_INSTALLED' } });
    expect(await handlers.get(PluginChannels.MANAGEMENT_ENABLE)!({}, {})).toMatchObject({
      ok: false,
      error: { code: 'INVALID_REQUEST' },
    });
  });

  it('writes an explicit grant subset through the management channel', async () => {
    const { db, handlers } = await setupManagement();

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_GRANTS_WRITE)!(
        {},
        { pluginId: 'demo.body', grants: { imports: [], exports: [] } },
      ),
    ).toEqual({ ok: true });
    expect(db.grants).toHaveLength(1);

    const list = (await handlers.get(PluginChannels.MANAGEMENT_LIST)!(
      {},
      {},
    )) as ManagementListBody;
    expect(list.plugins[0]?.grants).toEqual({ imports: [], exports: [] });

    expect(
      await handlers.get(PluginChannels.MANAGEMENT_GRANTS_WRITE)!(
        {},
        { pluginId: 'demo.body', grants: { imports: ['memoflow.unknown'], exports: [] } },
      ),
    ).toMatchObject({ ok: false, error: { code: 'GRANT_NOT_DECLARED' } });
  });
});

describe('plugin install/update atomicity (audit 08+09)', () => {
  function host() {
    return {
      start: vi.fn(async () => ({ tools: [], dispose: vi.fn(async () => {}) })),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
  }

  it('discards duplicate identities and mismatched updates without publishing or stopping', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const h = host();
    let pkg = demoPackage();
    const installer = fakeInstaller(() => pkg);
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      h,
    );
    await supervisor.install('demo/body@1.0.0');
    await supervisor.enable('demo.body');
    const running = registry.installations.get('demo.body');
    pkg = demoPackage({ repository: 'https://github.com/demo/other' });
    await expect(supervisor.install('demo/other@1.0.0')).rejects.toThrow('ALREADY_INSTALLED');
    pkg = demoPackage({ manifest: { ...demoManifest(), id: 'demo.other', version: '2.0.0' } });
    await expect(supervisor.update('demo.body')).rejects.toThrow('UPDATE_ID_MISMATCH');
    expect(installer.commit).toHaveBeenCalledTimes(1);
    expect(installer.discard).toHaveBeenCalledTimes(3);
    expect(h.removeCode).not.toHaveBeenCalled();
    expect(h.setSourceDisabled).not.toHaveBeenCalledWith('demo.body', true);
    expect(registry.installations.get('demo.body')).toBe(running);
  });

  it('stops before publishing and restarts the prior version if publication fails', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const h = host();
    let pkg = demoPackage();
    const installer = fakeInstaller(() => pkg);
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      h,
    );
    await supervisor.install('demo/body@1.0.0');
    const previousDispose = vi.fn(async () => {});
    h.start.mockResolvedValueOnce({ tools: [], dispose: previousDispose });
    await supervisor.enable('demo.body');
    pkg = demoPackage({ manifest: { ...demoManifest(), version: '1.1.0' } });
    installer.commit.mockImplementationOnce(async () => {
      expect(previousDispose).toHaveBeenCalledOnce();
      throw new Error('PUBLISH_FAILED');
    });
    await expect(supervisor.update('demo.body')).rejects.toThrow('PUBLISH_FAILED');
    expect(registry.installations.get('demo.body')).toMatchObject({
      state: 'enabled',
      desiredEnabled: true,
      manifest: { version: '1.0.0' },
    });
    expect(h.start).toHaveBeenCalledTimes(2);
    expect(h.removeCode).not.toHaveBeenCalled();
    expect(installer.discard).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous snapshot after the first enabling write fails and permits retry', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const h = host();
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      fakeInstaller(() => demoPackage()) as never,
      h,
    );
    const installed = await supervisor.install('demo/body@1.0.0');
    vi.spyOn(registry, 'save').mockRejectedValueOnce(new Error('DB_WRITE_FAILED'));
    await expect(supervisor.enable('demo.body')).rejects.toThrow('DB_WRITE_FAILED');
    expect(registry.installations.get('demo.body')).toBe(installed);
    expect(installed).toMatchObject({ state: 'installed', desiredEnabled: false, generation: 1 });
    expect(h.start).not.toHaveBeenCalled();
    await supervisor.enable('demo.body');
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');
  });

  it('drains an in-flight handshake on destroy and stops every sidecar even if one dispose fails', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const h = host();
    const installer = fakeInstaller((source) =>
      demoPackage({
        manifest: demoManifestForSource(source),
        repository: 'https://github.com/' + source,
      }),
    );
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      h,
    );
    await supervisor.install('demo/body');
    await supervisor.install('demo/other');
    const failedDispose = vi.fn(async () => {}).mockRejectedValueOnce(new Error('STOP_FAILED'));
    const otherDispose = vi.fn(async () => {});
    let release!: () => void;
    const handshake = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.start.mockResolvedValueOnce({ tools: [], dispose: otherDispose });
    await supervisor.enable('demo.other');
    h.start.mockImplementationOnce(async () => {
      await handshake;
      return { tools: [], dispose: failedDispose };
    });
    const enabling = supervisor.enable('demo.body');
    await vi.waitFor(() => expect(h.start).toHaveBeenCalledTimes(2));
    const shutdown = supervisor.destroy();
    expect(supervisor.destroy()).toBe(shutdown);
    await expect(supervisor.enable('demo.other')).rejects.toThrow('CONFLICT');
    release();
    await enabling;
    await shutdown;
    expect(failedDispose).toHaveBeenCalledOnce();
    expect(otherDispose).toHaveBeenCalledOnce();
    for (const id of ['demo.body', 'demo.other']) {
      expect(registry.installations.get(id)).toMatchObject({
        state: 'disabled',
        desiredEnabled: true,
      });
    }
  });

  it('cancels a stalled install download on destroy, releasing other sidecars without fallback', async () => {
    const codeRoot = await fs.mkdtemp(join(tmpdir(), 'plugin-cancel-'));
    try {
      const registry = new PluginRegistry(memoryDb() as never);
      // Plugin A is already running; plugin B is mid-download when the Profile closes.
      await registry.save({
        manifest: { ...demoManifest(), id: 'demo.body' },
        repository: 'https://github.com/demo/body',
        codeDirectory: '/code/demo.body/1.0.0',
        state: 'disabled',
        desiredEnabled: true,
        generation: 2,
      });
      const runningDispose = vi.fn(async () => {});
      const h = host();
      h.start.mockResolvedValueOnce({ tools: [], dispose: runningDispose });

      let stalled = false;
      let bodyCanceled = false;
      const signals: AbortSignal[] = [];
      const calls: string[] = [];
      // A body that never ends: the reported P2 download state.
      const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        if (init?.signal) signals.push(init.signal);
        stalled = true;
        const body = new ReadableStream({
          cancel() {
            bodyCanceled = true;
          },
        });
        return new Response(body, { status: 200 });
      });
      const installer = new PluginInstaller(codeRoot, request as never);
      const supervisor = new PluginRuntimeSupervisor(
        registry,
        new PluginToolRegistry(),
        installer,
        h as never,
      );
      await supervisor.restoreEnabled();
      expect(runningDispose).not.toHaveBeenCalled();

      // A pinned tag makes the old metadata fallback path reachable: canceling
      // must never be swallowed into a second (tarball) download.
      const installing = supervisor.install('demo/other@1.0.0');
      installing.catch(() => {});
      await vi.waitFor(() => expect(stalled).toBe(true));

      const shutdown = supervisor.destroy();
      const outcome = await Promise.race([
        shutdown.then(() => 'done'),
        new Promise((resolve) => setTimeout(() => resolve('HUNG'), 2_000)),
      ]);
      // The stalled body must not hold the module teardown open.
      expect(outcome).toBe('done');
      await expect(installing).rejects.toThrow('CANCELED');

      // The signal crossed the boundary: the request layer saw it aborted and
      // the stalled body was actively canceled rather than merely abandoned.
      expect(signals[0]?.aborted).toBe(true);
      expect(bodyCanceled).toBe(true);
      // No fallback download and no publish after cancellation.
      expect(calls).toHaveLength(1);
      expect(registry.installations.has('demo.other')).toBe(false);
      expect(await fs.readdir(codeRoot)).toEqual([]);
      // The unrelated running plugin still released its sidecar.
      expect(runningDispose).toHaveBeenCalledOnce();
      expect(registry.installations.get('demo.body')).toMatchObject({
        state: 'disabled',
        desiredEnabled: true,
      });
    } finally {
      await fs.rm(codeRoot, { recursive: true, force: true });
    }
  });

  it('waits for staged downloads and rejects queued work during shutdown', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const installer = fakeInstaller(
      () => demoPackage(),
      () => gate,
    );
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      host(),
    );
    const pending = expect(supervisor.install('demo/body')).rejects.toThrow('CONFLICT');
    const queued = expect(supervisor.install('demo/other')).rejects.toThrow('CONFLICT');
    await vi.waitFor(() => expect(installer.stage).toHaveBeenCalledOnce());
    const drained = vi.fn();
    const shutdown = supervisor.destroy().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    release();
    await shutdown;
    expect(installer.discard).toHaveBeenCalledOnce();
    expect(installer.commit).not.toHaveBeenCalled();
    expect(installer.stage).toHaveBeenCalledOnce();
    await Promise.all([pending, queued]);
  });

  it('serializes concurrent installs and rolls back published code when registration fails', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const installer = fakeInstaller(
      (source) => ({
        manifest: demoManifestForSource(source),
        repository: 'https://github.com/' + source.split('@')[0],
      }),
      async (source) => {
        order.push('start:' + source);
        if (source.includes('body')) await gate;
        order.push('end:' + source);
      },
    );
    const h = host();
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      h as never,
    );
    const first = supervisor.install('demo/body@1.0.0');
    const second = supervisor.install('demo/other@1.0.0');
    await vi.waitFor(() => expect(order).toEqual(['start:demo/body@1.0.0']));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([
      'start:demo/body@1.0.0',
      'end:demo/body@1.0.0',
      'start:demo/other@1.0.0',
      'end:demo/other@1.0.0',
    ]);

    // Registration failure after publish removes the orphan code directory.
    const failing = new PluginRegistry(db as never);
    failing.save = async () => {
      throw new Error('DB_WRITE_FAILED');
    };
    const orphanHost = host();
    const orphanSupervisor = new PluginRuntimeSupervisor(
      failing,
      new PluginToolRegistry(),
      fakeInstaller(() => ({
        manifest: { ...demoManifest(), id: 'demo.orphan' },
        repository: 'https://github.com/demo/orphan',
      })) as never,
      orphanHost as never,
    );
    await expect(orphanSupervisor.install('demo/orphan@1.0.0')).rejects.toThrow('DB_WRITE_FAILED');
    expect(orphanHost.removeCode).toHaveBeenCalledWith(
      expect.objectContaining({ codeDirectory: '/code/demo.orphan/1.0.0' }),
    );
    expect(failing.installations.has('demo.orphan')).toBe(false);
  });

  it('clears datasets on uninstall and prunes retired datasets on save', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    await registry.save({
      manifest: demoManifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 1,
    });
    expect(db.datasets.map((row) => row.id)).toEqual(['demo.body:demo.summary']);
    // A manifest that retires the dataset prunes its row on the next save.
    await registry.save({
      manifest: { ...demoManifest(), context: { datasets: [] } },
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 2,
    });
    expect(db.datasets).toEqual([]);
    await registry.save({
      manifest: demoManifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 3,
    });
    expect(db.datasets).toHaveLength(1);
    await registry.remove('demo.body');
    expect(db.datasets).toEqual([]);
  });

  it('updates in place preserving grants and enable intent, removing old code', async () => {
    const db = memoryDb();
    const registry = new PluginRegistry(db as never);
    const h = host();
    let version = '1.0.0';
    const installer = fakeInstaller(() => ({
      manifest: {
        ...demoManifest(),
        version,
        context: { datasets: version === '1.0.0' ? demoManifest().context.datasets : [] },
      },
      repository: 'https://github.com/demo/body',
    }));
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      h as never,
    );
    await supervisor.install('demo/body@1.0.0');
    await registry.saveGrants('demo.body', { imports: ['memoflow.task.propose'], exports: [] });
    await supervisor.enable('demo.body');
    expect(db.datasets).toHaveLength(1);

    // Same version is not an update: the staged package is neither committed
    // nor allowed to touch the running code directory.
    await expect(supervisor.update('demo.body')).rejects.toThrow('ALREADY_UP_TO_DATE');
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');
    expect(installer.commit).toHaveBeenCalledTimes(1);

    version = '1.1.0';
    const updated = await supervisor.update('demo.body');
    expect(updated.manifest.version).toBe('1.1.0');
    expect(updated.state).toBe('enabled');
    expect(updated.desiredEnabled).toBe(true);
    expect(registry.grantSetFor('demo.body')).toEqual({
      imports: ['memoflow.task.propose'],
      exports: [],
    });
    expect(h.removeCode).toHaveBeenCalledWith(
      expect.objectContaining({ codeDirectory: '/code/demo.body/1.0.0' }),
    );
    expect(db.datasets).toEqual([]);
    await expect(supervisor.update('demo.missing')).rejects.toThrow('NOT_INSTALLED');
  });
});

it('requires unique dataset declarations, including when restoring existing records', async () => {
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const manifest = demoManifest();
  const other = { ...manifest, id: 'demo.other' };
  const record = {
    manifest,
    repository: 'demo/body',
    codeDirectory: '/code/demo.body',
    state: 'enabled' as const,
    generation: 1,
  };
  registry.installations.set(manifest.id, record);

  expect(registry.ownsDataset(manifest.id, 'demo.summary')).toBe(true);
  expect(() => registry.assertDatasetClaims(other)).toThrow('CONFLICT');
  expect(() => registry.assertDatasetClaims(manifest)).not.toThrow();

  // Existing declarations may originate from an older build. Neither declaration wins.
  db.rows.push(
    { id: manifest.id, metadata: JSON.stringify(record) },
    { id: other.id, metadata: JSON.stringify({ ...record, manifest: other }) },
  );
  const restored = new PluginRegistry(db as never);
  await restored.load();
  expect(restored.ownsDataset(manifest.id, 'demo.summary')).toBe(false);
  expect(restored.ownsDataset(other.id, 'demo.summary')).toBe(false);
  expect(restored.readableDatasets()).toEqual([]);
});
