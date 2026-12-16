import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { PLUGIN_API_VERSION, PluginManifestSchema } from '@memoflow/plugin-contracts';
import {
  dataPluginManifest,
  pluginPackageArchive,
  rejectedPluginManifests,
  uiPluginManifest,
} from '@memoflow/plugin-contracts/fixtures/plugin-packages';
import { DesktopPluginHost } from './plugin-host';
import { PluginInstaller, unpackPluginArchive, validatePluginPackage } from './plugin-installer';
import { PluginRegistry } from './plugin-registry';
import { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import { PluginToolRegistry } from './plugin-tool-registry';
import { composePlugins } from '../runtime/compose-plugins';

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

function withVersion(manifest: object, version: string) {
  return { ...structuredClone(manifest), version };
}

describe('no-UI plugin package installation', () => {
  it('validates a data package without a UI entry and still requires declared UI files', () => {
    const files = unpackPluginArchive(pluginPackageArchive(dataPluginManifest));
    const manifest = validatePluginPackage(files, '1.0.0');
    expect(manifest.ui).toBeUndefined();
    expect([...files.keys()].sort()).toEqual([
      'checksums.json',
      'context/schema.json',
      'manifest.json',
    ]);

    const missingUi = pluginPackageArchive(
      { ...structuredClone(uiPluginManifest), artifacts: ['ui/index.html', 'context/schema.json'] },
      {},
      { includeUiFile: false },
    );
    expect(() => validatePluginPackage(unpackPluginArchive(missingUi), '1.0.0')).toThrow(
      'MISSING_ARTIFACT: ui/index.html',
    );

    const pagesWithoutUi = pluginPackageArchive(rejectedPluginManifests.pagesWithoutUi);
    expect(() => validatePluginPackage(unpackPluginArchive(pagesWithoutUi), '1.0.0')).toThrow();
  });

  it('installs, enables, updates, disables and uninstalls a no-UI package without touching UI files', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-data-'));
    try {
      const codeRoot = join(root, 'code');
      const dataRoot = join(root, 'data');
      const db = memoryDb();
      const registry = new PluginRegistry(db as never);
      const tools = new PluginToolRegistry();
      let releaseVersion = '1.0.0';
      let releaseManifest: object = structuredClone(dataPluginManifest);
      const request = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/releases/latest') || url.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: releaseVersion,
              assets: [
                {
                  name: 'plugin.tgz',
                  browser_download_url: `https://github.com/demo/data/${releaseVersion}.tgz`,
                },
              ],
            }),
          );
        }
        if (url.endsWith(`/${releaseVersion}.tgz`)) {
          return new Response(Uint8Array.from(pluginPackageArchive(releaseManifest)));
        }
        throw new Error('UNEXPECTED_URL ' + url);
      });
      const installer = new PluginInstaller(codeRoot, request as never);
      const host = new DesktopPluginHost(codeRoot, dataRoot, db as never);
      const supervisor = new PluginRuntimeSupervisor(registry, tools, installer, host);

      await supervisor.install('demo/data@1.0.0');
      expect(registry.installations.get('demo.data')?.manifest.version).toBe('1.0.0');
      expect(await fs.readFile(join(codeRoot, 'demo.data/1.0.0/context/schema.json'), 'utf8')).toBe(
        '{}',
      );
      await expect(fs.stat(join(codeRoot, 'demo.data/1.0.0/ui/index.html'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      await supervisor.enable('demo.data');
      expect(registry.installations.get('demo.data')?.state).toBe('enabled');
      // Declarations are inert in M03: no contribution export becomes an Agent tool.
      expect(tools.list()).toEqual([]);

      releaseVersion = '1.1.0';
      releaseManifest = withVersion(dataPluginManifest, '1.1.0');
      const updated = await supervisor.update('demo.data');
      expect(updated.manifest.version).toBe('1.1.0');
      expect(updated.state).toBe('enabled');
      await expect(fs.stat(join(codeRoot, 'demo.data/1.0.0'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await fs.readFile(join(codeRoot, 'demo.data/1.1.0/context/schema.json'), 'utf8')).toBe(
        '{}',
      );

      await supervisor.disable('demo.data');
      expect(registry.installations.get('demo.data')?.state).toBe('disabled');
      await supervisor.uninstall('demo.data');
      expect(registry.installations.has('demo.data')).toBe(false);
      await expect(fs.stat(join(codeRoot, 'demo.data/1.1.0'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the previous no-UI install intact when an update manifest is rejected', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-data-reject-'));
    try {
      const codeRoot = join(root, 'code');
      const dataRoot = join(root, 'data');
      const db = memoryDb();
      const registry = new PluginRegistry(db as never);
      const tools = new PluginToolRegistry();
      let releaseVersion = '1.0.0';
      let releaseManifest: object = structuredClone(dataPluginManifest);
      const request = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/releases/latest') || url.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: releaseVersion,
              assets: [
                {
                  name: 'plugin.tgz',
                  browser_download_url: `https://github.com/demo/data/${releaseVersion}.tgz`,
                },
              ],
            }),
          );
        }
        if (url.endsWith(`/${releaseVersion}.tgz`)) {
          return new Response(Uint8Array.from(pluginPackageArchive(releaseManifest)));
        }
        throw new Error('UNEXPECTED_URL ' + url);
      });
      const installer = new PluginInstaller(codeRoot, request as never);
      const host = new DesktopPluginHost(codeRoot, dataRoot, db as never);
      const supervisor = new PluginRuntimeSupervisor(registry, tools, installer, host);

      await supervisor.install('demo/data@1.0.0');
      await supervisor.enable('demo.data');
      const marker = join(codeRoot, 'demo.data/1.0.0/running');
      await fs.writeFile(marker, 'live');

      releaseVersion = '1.2.0';
      releaseManifest = withVersion(rejectedPluginManifests.foreignExport, '1.2.0');
      await expect(supervisor.update('demo.data')).rejects.toThrow();
      expect(registry.installations.get('demo.data')?.manifest.version).toBe('1.0.0');
      expect(registry.installations.get('demo.data')?.state).toBe('enabled');
      expect(await fs.readFile(marker, 'utf8')).toBe('live');
      expect(tools.list()).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stages a no-UI development update without reading a UI entry', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-data-dev-'));
    try {
      const installer = new PluginInstaller(root, vi.fn() as never);
      const current = PluginManifestSchema.parse(dataPluginManifest);
      const archive = join(root, 'preview.tgz');
      await fs.writeFile(
        archive,
        pluginPackageArchive(withVersion(dataPluginManifest, '1.0.1-dev.1')),
      );
      const staged = await installer.stageDevelopmentUpdate(
        archive,
        current,
        'https://github.com/demo/data',
      );
      expect(staged?.manifest.version).toBe('1.0.1-dev.1');
      expect(await fs.readFile(join(staged!.stagingDirectory, 'context/schema.json'), 'utf8')).toBe(
        '{}',
      );
      await expect(fs.stat(join(staged!.stagingDirectory, 'ui/index.html'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await installer.discard(staged!);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('no-UI plugin UI host protection', () => {
  it('refuses page/session opens and registers no synthetic navigation entries', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-no-ui-host-'));
    try {
      const codeRoot = join(root, 'code');
      const codeDirectory = join(codeRoot, 'demo.data/1.0.0');
      await fs.mkdir(codeDirectory, { recursive: true });
      const db = memoryDb();
      const registry = new PluginRegistry(db as never);
      registry.installations.set('demo.data', {
        manifest: PluginManifestSchema.parse(dataPluginManifest),
        repository: 'https://github.com/demo/data',
        codeDirectory,
        state: 'enabled',
        generation: 1,
      });
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: codeRoot, pluginDataRoot: join(root, 'data') },
        registry,
        tools: new PluginToolRegistry(),
      });

      expect(PLUGIN_API_VERSION).toBe('1.2.0');
      expect(() => composed.ui.openSession('demo.data')).toThrow('PLUGIN_UI_UNAVAILABLE');
      const resource = await composed.ui.resources({
        url: 'memoflow-plugin://demo.data/1.0.0/ui/index.html',
        method: 'GET',
      });
      expect(resource.status).toBe(404);
      expect(resource.headers['x-memoflow-plugin-error']).toBe('UI_UNAVAILABLE');

      const list = composed.management.listRequest({});
      expect(list.ok && list.plugins[0]).toMatchObject({
        id: 'demo.data',
        pages: [],
        pageEntries: [],
        cards: [],
      });

      const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
      composed.ui.attach({
        protocol: { handle: () => undefined, unhandle: () => undefined },
        ipc: {
          handle: (channel, listener) => handlers.set(channel, listener),
          removeHandler: (channel) => handlers.delete(channel),
          send: () => undefined,
        },
      });
      const open = handlers.get(PluginChannels.UI_OPEN_SESSION)!({}, { pluginId: 'demo.data' });
      expect(open).toEqual({
        ok: false,
        error: { code: 'BRIDGE_SESSION_UNAVAILABLE', message: 'PLUGIN_UI_UNAVAILABLE' },
      });
      composed.ui.detach();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
