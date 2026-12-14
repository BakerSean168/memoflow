import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { satisfies } from 'semver';
import { describe, expect, it, vi } from 'vitest';
import {
  PluginManifestSchema,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import { createPluginManagementService } from './plugin-management';
import { PluginInstaller, unpackPluginArchive, validatePluginPackage } from './plugin-installer';
import { PluginRegistry } from './plugin-registry';
import { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import { PluginToolRegistry } from './plugin-tool-registry';

function manifest(version = '1.0.0'): PluginManifest {
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: 'demo.body',
    version,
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

function tar(entries: Record<string, string>) {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header.write('0', 156, 1, 'ascii');
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function packageArchive(version = '1.0.0', tamper = false, sidecar = false, engine = '^1.0.0') {
  const metadata = manifest(version);
  metadata.engines.memoflowPluginApi = engine;
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify(metadata),
    'ui/index.html': 'hello',
    'context/schema.json': '{}',
  };
  if (sidecar) {
    metadata.sidecar = {
      protocol: 'mcp-stdio',
      binaries: { linux: 'bin/kernel' },
      handshakeTimeoutMs: 10000,
      callTimeoutMs: 30000,
    };
    metadata.artifacts.push('bin/kernel');
    files['manifest.json'] = JSON.stringify(metadata);
    files['bin/kernel'] = '#!/bin/sh\nexit 0\n';
  }
  const checksums = Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      {
        sha256: createHash('sha256').update(content).digest('hex'),
        size: Buffer.byteLength(content),
      },
    ]),
  );
  if (tamper) files['ui/index.html'] = 'tampered';
  files['checksums.json'] = JSON.stringify(checksums);
  return tar(files);
}

describe('archive unpacking', () => {
  it('normalizes the release packager leading ./ and keeps traversal rejected', () => {
    const files = unpackPluginArchive(
      tar({
        './manifest.json': '{}',
        './ui/index.html': 'hello',
        './ui/assets/app.js': 'code',
      }),
    );
    expect([...files.keys()].sort()).toEqual([
      'manifest.json',
      'ui/assets/app.js',
      'ui/index.html',
    ]);

    expect(() => unpackPluginArchive(tar({ 'ui/./app.js': 'x' }))).toThrow('INVALID_PATH');
    expect(() => unpackPluginArchive(tar({ '../escape.txt': 'x' }))).toThrow('INVALID_PATH');
  });
});

describe('owner-UI package compatibility', () => {
  it('accepts legacy packages and the 1.1 contract, but not a newer incompatible API', () => {
    expect(PLUGIN_API_VERSION).toBe('1.1.0');
    expect(satisfies('1.0.0', '>=1.1.0 <2.0.0')).toBe(false);
    expect(validatePluginPackage(unpackPluginArchive(packageArchive()), '1.0.0').version).toBe(
      '1.0.0',
    );
    expect(
      validatePluginPackage(
        unpackPluginArchive(packageArchive('0.2.0', false, false, '>=1.1.0 <2.0.0')),
        '0.2.0',
      ).version,
    ).toBe('0.2.0');
    expect(() =>
      validatePluginPackage(
        unpackPluginArchive(packageArchive('0.2.0', false, false, '>=1.2.0')),
        '0.2.0',
      ),
    ).toThrow('INCOMPATIBLE_API');
  });
});

describe('explicit development package upgrade', () => {
  it('stages a new verified version without overwriting the old code or downloading', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'plugin-dev-upgrade-'));
    try {
      const request = vi.fn();
      const installer = new PluginInstaller(root, request as never);
      const old = manifest();
      const archive = join(root, 'preview.tgz');
      await fs.writeFile(archive, packageArchive('1.0.1-dev.1'));
      const staged = await installer.stageDevelopmentUpdate(
        archive,
        old,
        'https://github.com/demo/body',
      );
      expect(staged?.manifest.version).toBe('1.0.1-dev.1');
      expect(await fs.readFile(join(staged!.stagingDirectory, 'ui/index.html'), 'utf8')).toBe(
        'hello',
      );
      const result = await installer.commit(staged!);
      expect(request).not.toHaveBeenCalled();
      expect(await fs.readFile(join(result.codeDirectory, 'ui/index.html'), 'utf8')).toBe('hello');
      await expect(
        installer.stageDevelopmentUpdate(archive, result.manifest, result.repository),
      ).resolves.toBeUndefined();
      await fs.writeFile(archive, packageArchive('1.0.2-dev.1', true));
      await expect(
        installer.stageDevelopmentUpdate(archive, old, result.repository),
      ).rejects.toThrow('CHECKSUM_MISMATCH');
      await fs.writeFile(archive, packageArchive('1.0.2-dev.1', false, true));
      await expect(
        installer.stageDevelopmentUpdate(archive, old, result.repository),
      ).rejects.toThrow('LOCAL_PACKAGE_CONTRACT_CHANGED');
      expect(await fs.readFile(join(result.codeDirectory, 'ui/index.html'), 'utf8')).toBe('hello');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('GitHub direct installation', () => {
  it('prefers a release asset and records repository, tag and verified code', async () => {
    const codeRoot = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-code-'));
    const calls: string[] = [];
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/releases/latest'))
        return new Response(
          JSON.stringify({
            tag_name: '1.0.0',
            assets: [
              {
                name: 'plugin.tgz',
                browser_download_url:
                  'https://github.com/demo/body/releases/download/1.0.0/plugin.tgz',
              },
            ],
          }),
        );
      if (url.endsWith('/plugin.tgz')) return new Response(packageArchive());
      throw new Error('UNEXPECTED_URL ' + url);
    });
    const installer = new PluginInstaller(codeRoot, request as never);
    const staged = await installer.stage('https://github.com/demo/body');
    await expect(fs.stat(join(codeRoot, 'demo.body'))).rejects.toMatchObject({ code: 'ENOENT' });
    const result = await installer.commit(staged);
    expect(calls[0]).toContain('/releases/latest');
    expect(calls[1]).toContain('/plugin.tgz');
    expect(result).toMatchObject({
      repository: 'https://github.com/demo/body',
      tag: '1.0.0',
    });
    expect(result.manifest.id).toBe('demo.body');
    await expect(fs.stat(join(result.codeDirectory, 'manifest.json'))).resolves.toBeTruthy();
    await fs.rm(codeRoot, { recursive: true, force: true });
  });

  it('accepts publisher-prefixed plugin release tags while enforcing the package version', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'plugin-prefixed-tag-'));
    try {
      const request = vi.fn(async (input: string | URL | Request) =>
        String(input).includes('/releases/tags/')
          ? new Response(
              JSON.stringify({
                tag_name: 'demo-plugin-v1.0.0',
                assets: [
                  {
                    name: 'plugin.tgz',
                    browser_download_url: 'https://github.com/demo/body/plugin.tgz',
                  },
                ],
              }),
            )
          : new Response(packageArchive()),
      );
      const result = await new PluginInstaller(root, request as never).stage(
        'demo/body@demo-plugin-v1.0.0',
      );
      expect(result.tag).toBe('demo-plugin-v1.0.0');
      expect(result.manifest.version).toBe('1.0.0');
      const files = unpackPluginArchive(packageArchive());
      expect(() => validatePluginPackage(files, 'demo-plugin-v2.0.0')).toThrow('VERSION_MISMATCH');
      expect(() => validatePluginPackage(files, 'other-plugin-v1.0.0')).toThrow('VERSION_MISMATCH');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('extracts the verified sidecar and sets executable bits on POSIX', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'plugin-executable-'));
    try {
      const installer = new PluginInstaller(
        root,
        (async () => new Response(packageArchive('1.0.0', false, true))) as never,
      );
      const result = await installer.commit(await installer.stage('demo/body@1.0.0'));
      expect(await fs.readFile(join(result.codeDirectory, 'bin/kernel'), 'utf8')).toBe(
        '#!/bin/sh\nexit 0\n',
      );
      // NTFS/Windows does not implement POSIX executable mode bits.
      if (process.platform !== 'win32') {
        expect((await fs.stat(join(result.codeDirectory, 'bin/kernel'))).mode & 0o100).toBe(0o100);
        expect((await fs.stat(join(result.codeDirectory, 'ui/index.html'))).mode & 0o111).toBe(0);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to the tag tarball when the release has no package asset', async () => {
    const codeRoot = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-code-'));
    const calls: string[] = [];
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/releases/tags/1.2.0')) return new Response('', { status: 404 });
      if (url.includes('/tarball/1.2.0')) return new Response(packageArchive('1.2.0'));
      throw new Error('UNEXPECTED_URL ' + url);
    });
    const installer = new PluginInstaller(codeRoot, request as never);
    const result = await installer.stage('demo/body@1.2.0');
    expect(calls.some((url) => url.includes('/tarball/1.2.0'))).toBe(true);
    expect(result.tag).toBe('1.2.0');
    await fs.rm(codeRoot, { recursive: true, force: true });
  });

  it('rejects a tag that disagrees with manifest.version and checksum tampering', async () => {
    const codeRoot = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-code-'));
    const mismatch = new PluginInstaller(
      codeRoot,
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/releases/latest'))
          return new Response(
            JSON.stringify({
              tag_name: '2.0.0',
              assets: [
                {
                  name: 'plugin.tgz',
                  browser_download_url: 'https://github.com/demo/body/2.0.0.tgz',
                },
              ],
            }),
          );
        if (url.endsWith('/2.0.0.tgz')) return new Response(packageArchive('1.0.0'));
        throw new Error('UNEXPECTED_URL ' + url);
      }) as never,
    );
    await expect(mismatch.stage('demo/body')).rejects.toThrow('VERSION_MISMATCH');

    const tampered = new PluginInstaller(
      codeRoot,
      vi.fn(async () => new Response(packageArchive('1.0.0', true))) as never,
    );
    await expect(tampered.stage('demo/body@1.0.0')).rejects.toThrow('CHECKSUM_MISMATCH');
    await expect(fs.stat(join(codeRoot, 'demo.body'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(codeRoot, { recursive: true, force: true });
  });
});

describe('repeat installation', () => {
  it('rejects the same repository before downloading a second copy', async () => {
    const db = {
      getAll: async () => [],
      execute: vi.fn(async () => ({})),
      writeTransaction: async (work: (tx: unknown) => unknown) => work(db),
    };
    const registry = new PluginRegistry(db as never);
    registry.installations.set('demo.body', {
      manifest: manifest(),
      repository: 'https://github.com/demo/body',
      codeDirectory: '/code/demo.body/1.0.0',
      state: 'installed',
      generation: 1,
    });
    const installer = { stage: vi.fn() };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      new PluginToolRegistry(),
      installer as never,
      {} as never,
    );
    await expect(supervisor.install('demo/body@1.0.0')).rejects.toThrow('ALREADY_INSTALLED');
    expect(installer.stage).not.toHaveBeenCalled();
  });
});

describe('settings installation entrypoint', () => {
  it('installs a checksummed GitHub package through management and immediately lists it', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'settings-plugin-'));
    try {
      const installer = new PluginInstaller(
        root,
        (async (input) =>
          new Response(
            String(input).startsWith('https://api.github.com/')
              ? JSON.stringify({
                  tag_name: '1.0.0',
                  assets: [
                    {
                      name: 'plugin.tar.gz',
                      browser_download_url:
                        'https://github.com/demo/body/releases/download/1.0.0/plugin.tar.gz',
                    },
                  ],
                })
              : packageArchive(),
          )) as typeof fetch,
      );
      const installations = new Map();
      const registry = {
        installations,
        save: async (record: { manifest: PluginManifest }) => {
          installations.set(record.manifest.id, record);
        },
        grantSetFor: () => ({ imports: [], exports: [] }),
        saveGrants: async () => {},
      };
      const supervisor = new PluginRuntimeSupervisor(
        registry as never,
        new PluginToolRegistry(),
        installer,
        {} as never,
      );
      const management = createPluginManagementService({ registry: registry as never, supervisor });
      expect(await management.installRequest({ source: 'demo/body@1.0.0' })).toEqual({ ok: true });
      const result = management.listRequest({});
      expect(result.ok && result.plugins[0]).toMatchObject({
        id: 'demo.body',
        state: 'installed',
        version: '1.0.0',
      });
      expect(await fs.readFile(join(root, 'demo.body/1.0.0/ui/index.html'), 'utf8')).toBe('hello');
      expect(await management.installRequest({ source: 'demo/body@1.0.0' })).toMatchObject({
        ok: false,
        error: { message: 'ALREADY_INSTALLED' },
      });
      // A different repository can publish the same manifest id and version.
      // Reject it without replacing the actual directory or leaking staging.
      const marker = join(root, 'demo.body/1.0.0/running');
      await fs.writeFile(marker, 'live');
      await expect(supervisor.install('demo/other@1.0.0')).rejects.toThrow('ALREADY_INSTALLED');
      await expect(supervisor.update('demo.body')).rejects.toThrow('ALREADY_UP_TO_DATE');
      expect(await fs.readFile(marker, 'utf8')).toBe('live');
      expect(await fs.readdir(root)).toEqual(['demo.body']);
      expect(await management.installRequest({ source: 'file:///tmp/plugin' })).toMatchObject({
        ok: false,
        error: { message: 'INVALID_SOURCE' },
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('orphan publish cleanup (audit 08)', () => {
  it('replaces a leftover destination directory instead of failing ENOTEMPTY', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'orphan-plugin-'));
    try {
      // Leftover from a crashed/failed earlier publish of the same version.
      await fs.mkdir(join(root, 'demo.body/1.0.0/stale'), { recursive: true });
      await fs.writeFile(join(root, 'demo.body/1.0.0/stale/old.txt'), 'stale');
      const installer = new PluginInstaller(
        root,
        (async (input) =>
          new Response(
            String(input).startsWith('https://api.github.com/')
              ? JSON.stringify({
                  tag_name: '1.0.0',
                  assets: [
                    {
                      name: 'plugin.tar.gz',
                      browser_download_url:
                        'https://github.com/demo/body/releases/download/1.0.0/plugin.tar.gz',
                    },
                  ],
                })
              : packageArchive(),
          )) as typeof fetch,
      );
      const installed = await installer.commit(await installer.stage('demo/body@1.0.0'));
      expect(installed.codeDirectory).toBe(join(root, 'demo.body/1.0.0'));
      expect(await fs.readFile(join(root, 'demo.body/1.0.0/ui/index.html'), 'utf8')).toBe('hello');
      await expect(fs.stat(join(root, 'demo.body/1.0.0/stale'))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('bounded install downloads', () => {
  it('aborts a stalled response body through the caller signal without falling back', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'plugin-cancel-installer-'));
    try {
      const controller = new AbortController();
      let bodyCanceled = false;
      const calls: string[] = [];
      // Metadata resolves, the package body never ends: the reported stall.
      const request = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('/releases/tags/'))
          return new Response(
            JSON.stringify({
              tag_name: '1.0.0',
              assets: [
                {
                  name: 'plugin.tgz',
                  browser_download_url: 'https://github.com/demo/body/plugin.tgz',
                },
              ],
            }),
          );
        return new Response(
          new ReadableStream({
            cancel() {
              bodyCanceled = true;
            },
          }),
        );
      });
      const installer = new PluginInstaller(root, request as never);
      const staging = installer.stage('demo/body@1.0.0', controller.signal);
      staging.catch(() => {});
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      controller.abort();
      await expect(staging).rejects.toThrow('CANCELED');
      // Cancellation must reach the body and stop the chain, not retry it.
      expect(bodyCanceled).toBe(true);
      expect(calls).toHaveLength(2);
      // Nothing was staged for a download the caller abandoned.
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('expires a stalled body on the total budget even if the request ignores the signal', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'plugin-timeout-'));
    try {
      let bodyCanceled = false;
      const request = vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes('/releases/tags/'))
          return new Response(
            JSON.stringify({
              tag_name: '1.0.0',
              assets: [
                {
                  name: 'plugin.tgz',
                  browser_download_url: 'https://github.com/demo/body/plugin.tgz',
                },
              ],
            }),
          );
        // Deliberately ignores `init.signal`, like a socket that never errors.
        return new Response(
          new ReadableStream({
            cancel() {
              bodyCanceled = true;
            },
          }),
        );
      });
      // A tiny budget keeps the regression fast while exercising the real bound.
      const installer = new PluginInstaller(root, request as never, 50);
      await expect(installer.stage('demo/body@1.0.0')).rejects.toThrow('DOWNLOAD_TIMEOUT');
      expect(bodyCanceled).toBe(true);
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
