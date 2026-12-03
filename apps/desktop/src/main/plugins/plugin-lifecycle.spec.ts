import { describe, expect, it, vi } from 'vitest';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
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
    capabilities: { imports: [], exports: [] },
    context: { datasets: [] },
    contributes: {},
  });
}

function memoryDb() {
  const rows: Array<{ id: string; metadata: string }> = [];
  const db = {
    rows,
    getAll: async <T>() => rows.slice() as T[],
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
      return {};
    }),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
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
    const installer = {
      install: async () => ({
        manifest: demoManifest(),
        codeDirectory: '/code/demo.body/1.0.0',
        repository: 'https://github.com/demo/body',
      }),
    };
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

  it('never restores a running plugin on load and preserves a never-enabled install', async () => {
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
      generation: 3,
    });
    expect(reopened.installations.get('demo.other')).toMatchObject({
      state: 'installed',
      generation: 4,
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
      {
        install: async () => ({
          manifest: demoManifest(),
          codeDirectory: '/code/demo.body/1.0.0',
          repository: 'https://github.com/demo/body',
        }),
      } as never,
      host as never,
    );
    await supervisor.install('demo/body@1.0.0');
    const pending = supervisor.enable('demo.body');
    await expect(supervisor.enable('demo.body')).rejects.toThrow('CONFLICT');
    release();
    await pending;
  });
});
