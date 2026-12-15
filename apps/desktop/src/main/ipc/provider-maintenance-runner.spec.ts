import * as vendor from './vendor-cli-installation';
import { deflateRawSync } from 'node:zlib';
import { readdir } from 'node:fs/promises';
import { openCodePin } from './opencode-release';
import { ProviderMaintenanceChannels } from '@memoflow/desktop-contracts';
import { mkdtemp, rm, readFile, writeFile, unlink, symlink, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { maintain, managedReleases, type Action, type Guard } from './provider-maintenance-runner';
import { verify, download, type Version } from './vendor-cli-installation';
vi.mock('./vendor-cli-installation', async (original) => ({
  ...(await original<typeof import('./vendor-cli-installation')>()),
  verify: vi.fn(),
  download: vi.fn(async () => Buffer.from('fixture')),
}));
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'managed-cli-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});
it.each([
  ['win32', 'x64', true, true],
  ['linux', 'x64', true, false],
  ['darwin', 'x64', false, false],
  ['win32', 'arm64', false, false],
  ['linux', 'arm64', false, false],
] as const)(
  'reports package availability from the %s/%s Electron runtime',
  (platform, arch, codex, opencode) => {
    expect(vendor.supportsManagedProvider('codex', platform, arch)).toBe(codex);
    expect(vendor.supportsManagedProvider('opencode', platform, arch)).toBe(opencode);
  },
);
function run(
  action: Action,
  version: Version = '0.177.4',
  guard: Guard = async (_, commit) => commit(() => undefined),
  signal = new AbortController().signal,
) {
  return maintain(root, version, action, signal, guard, () => undefined);
}
it('keeps prior version and refuses referenced removal, restores missing file', async () => {
  const old = await run('install', '0.177.3');
  const path = await run('update');
  expect(await run('select', '0.177.3')).toBe(old);
  await expect(
    run('remove', '0.177.4', async () => {
      throw Error('referenced');
    }),
  ).rejects.toThrow('referenced');
  await unlink(path!);
  expect(await run('repair')).toBe(path);
  expect(await run('remove')).toBeNull();
  expect(await run('select', '0.177.3')).toBe(old);
});
it('does not publish a failed version probe or interrupted download', async () => {
  vi.mocked(verify).mockRejectedValueOnce(Error('version'));
  await expect(run('install')).rejects.toThrow('version');
  const abort = new AbortController();
  vi.mocked(download).mockImplementationOnce(async () => {
    abort.abort();
    return Buffer.from('fixture');
  });
  await expect(run('install', '0.177.4', undefined, abort.signal)).rejects.toThrow();
  await expect(run('select')).rejects.toThrow();
});
it('rejects changed binaries, competing writers and linked files', async () => {
  const path = await run('install');
  await run('remove', '0.177.4', async () => {
    await expect(run('install', '0.177.3')).rejects.toThrow(/EEXIST/);
  });
  await writeFile(path!, 'foreign');
  await expect(run('remove')).rejects.toThrow('unowned');
  await expect(run('select')).rejects.toThrow('unowned');
  vi.mocked(download).mockResolvedValueOnce(Buffer.from('different'));
  await expect(run('repair')).rejects.toThrow('changed');
  expect(await readFile(path!, 'utf8')).toBe('foreign');
  await expect(
    run('repair', '0.177.4', async (_, commit) => {
      await writeFile(path!, 'race');
      await commit(() => undefined);
    }),
  ).rejects.toThrow('changed');
  expect(await readFile(path!, 'utf8')).toBe('race');
  await run('repair');
  expect(await readFile(path!, 'utf8')).toBe('fixture');
  const receipt = join(path!, '..', 'receipt');
  const record = await readFile(receipt, 'utf8');
  await writeFile(receipt, record + 'x');
  await expect(run('repair')).rejects.toThrow('unowned');
  await writeFile(receipt, record);
  const external = join(root, 'external');
  await writeFile(external, 'fixture');
  await unlink(path!);
  await symlink(external, path!);
  await expect(run('remove')).rejects.toThrow('unsafe');
  expect(await readFile(external, 'utf8')).toBe('fixture');
});
it('rejects non-pinned data and arbitrary redirects before decompression', async () => {
  const source = await vi.importActual<typeof import('./vendor-cli-installation')>(
    './vendor-cli-installation',
  );
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('bad', { headers: { 'content-length': '3' } }))
    .mockResolvedValueOnce(Response.redirect('https://example.org'));
  vi.stubGlobal('fetch', fetcher);
  await expect(source.download('0.177.4', new AbortController().signal)).rejects.toThrow(
    'integrity',
  );
  await expect(source.download('0.177.4', new AbortController().signal)).rejects.toThrow(
    'redirect',
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
});

const shell = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  handle: vi.fn(),
  confirm: vi.fn(),
  database: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: shell.expose },
  ipcRenderer: { invoke: shell.invoke },
  ipcMain: { handle: shell.handle },
  dialog: { showMessageBox: shell.confirm },
}));
vi.mock('../database/powersync', () => ({ getPowerSyncDatabase: shell.database }));
it('routes only allowlisted main-frame calls and rechecks maintenance eligibility at commit', async () => {
  const { registerManagedProviderCli } = await import('./provider-installation-gate');
  await import('../../preload/preload');
  const bridge = shell.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  let single = true;
  let idle = true;
  let profile = 'profile';
  const rows: { record_json: string }[] = [];
  shell.database.mockReturnValue({
    writeTransaction: (fn: (tx: unknown) => Promise<void>) => fn({ getAll: async () => rows }),
  });
  shell.confirm.mockResolvedValue({ response: 1 });
  registerManagedProviderCli(
    root,
    () => ({ webContents: sender }) as unknown as import('electron').BrowserWindow,
    () => profile,
    async (_, work) => {
      if (!single) throw Error('multiple');
      await work();
    },
    () => idle,
  );
  const channel = ProviderMaintenanceChannels.MANAGED_CODEX;
  const handler = shell.handle.mock.calls.find(([key]) => key === channel)?.[1];
  shell.invoke.mockImplementation((key, payload) => {
    expect(key).toBe(channel);
    return handler(event, payload);
  });
  const openCode = shell.handle.mock.calls.find(
    ([key]) => key === ProviderMaintenanceChannels.MANAGED_OPENCODE,
  )?.[1];
  expect((await handler(event, { action: 'status' })).data).toEqual({
    supported: true,
    stage: 'idle',
  });
  expect((await openCode(event, { action: 'status' })).data).toEqual({
    supported: vendor.supportsManagedProvider('opencode'),
    stage: 'idle',
  });
  expect((await openCode(event, { action: 'install', version: '0.177.3' })).ok).toBe(false);
  expect((await handler(event, { action: 'install', version: '2.4.3' })).ok).toBe(false);
  expect(
    (await openCode(event, { action: 'install', version: '2.4.3', url: 'https://example.invalid' }))
      .ok,
  ).toBe(false);
  expect((await openCode(event, { action: 'update', version: '2.4.3' })).ok).toBe(false);
  expect(shell.confirm).not.toHaveBeenCalled();
  await expect(bridge.invoke(channel + ':unknown')).rejects.toThrow('not allowed');
  expect(shell.invoke).not.toHaveBeenCalled();
  const invoke = (action: string) => bridge.invoke(channel, { action, version: '0.177.3' });
  event.senderFrame = {};
  expect((await invoke('install')).ok).toBe(false);
  event.senderFrame = sender.mainFrame;
  let dismiss!: () => void;
  shell.confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        dismiss = () => resolve({ response: 0 });
      }),
  );
  const pending = invoke('install');
  expect((await handler(event, { action: 'status' })).data.stage).toBe('confirm');
  expect((await openCode(event, { action: 'status' })).data.stage).toBe('idle');
  profile = 'second-profile';
  expect((await handler(event, { action: 'status' })).data.stage).toBe('idle');
  expect((await handler(event, { action: 'cancel' })).ok).toBe(false);
  dismiss();
  expect((await pending).data.stage).toBe('cancelled');
  profile = 'profile';
  const {
    data: { path },
  } = await invoke('install');
  expect(
    (await handler(event, { action: 'list', configuredPath: path })).data.releases.filter(
      (row: { configured?: boolean }) => row.configured,
    ),
  ).toMatchObject([{ version: '0.177.3' }]);
  expect((await handler(event, { action: 'list', configuredPath: 'relative/codex' })).ok).toBe(
    false,
  );
  expect(
    (await handler(event, { action: 'repair', version: '0.177.3', configuredPath: path })).ok,
  ).toBe(false);
  rows.push({
    record_json: JSON.stringify({ nativeConfig: { executablePath: path }, enabled: false }),
  });
  for (const action of ['repair', 'remove']) expect((await invoke(action)).ok).toBe(false);
  rows.length = 0;
  single = false;
  expect((await invoke('remove')).ok).toBe(false);
  single = true;
  vi.mocked(verify).mockImplementationOnce(async () => {
    idle = false;
  });
  expect((await invoke('repair')).ok).toBe(false);
  expect((await invoke('remove')).ok).toBe(false);
  idle = true;
  vi.mocked(download).mockImplementationOnce(async () => {
    await invoke('cancel');
    return Buffer.from('fixture');
  });
  expect((await invoke('repair')).data.stage).toBe('cancelled');
  expect(await readFile(path, 'utf8')).toBe('fixture');
  expect((await invoke('remove')).ok).toBe(true);
});

it('reports managed state without installing and retains the exact path after cancellation', async () => {
  expect(await managedReleases(root)).toEqual([
    {
      version: '0.177.4',
      state: 'missing',
      source: expect.stringMatching(/^codex-.+\.zst$/),
      recommended: true,
    },
    {
      version: '0.177.3',
      state: 'missing',
      source: expect.stringMatching(/^codex-.+\.zst$/),
      recommended: false,
    },
  ]);
  const old = await run('install', '0.177.3');
  expect(
    (await managedReleases(root, 'codex', old!))
      .filter((row) => row.configured)
      .map((row) => row.version),
  ).toEqual(['0.177.3']);
  expect(
    (await managedReleases(root, 'codex', join(root, 'external', 'codex'))).some(
      (row) => row.configured,
    ),
  ).toBe(false);
  expect(vi.mocked(verify).mock.lastCall?.[1]).toBe('0.177.3');
  expect(await run('select', '0.177.3')).toBe(old);
  const abort = new AbortController();
  vi.mocked(download).mockImplementationOnce(async () => {
    abort.abort();
    return Buffer.from('fixture');
  });
  await expect(run('update', '0.177.4', undefined, abort.signal)).rejects.toThrow();
  const probes = vi.mocked(verify).mock.calls.length;
  for (let poll = 0; poll < 3; poll++) {
    expect((await managedReleases(root)).map((row) => row.state)).toEqual(['missing', 'installed']);
    expect(await run('select', '0.177.3')).toBe(old);
  }
  expect(vi.mocked(verify)).toHaveBeenCalledTimes(probes);
  await writeFile(old!, 'damaged');
  expect((await managedReleases(root)).map((row) => row.state)).toEqual(['missing', 'damaged']);
  await run('repair', '0.177.3');
  expect(await run('select', '0.177.3')).toBe(old);
  await truncate(join(old!, '..', 'receipt'), 1_000_000);
  expect((await managedReleases(root)).map((row) => row.state)).toEqual(['missing', 'blocked']);
});

it('never accepts an unreviewed Windows archive, a baseline swap, or another host', async () => {
  expect(openCodePin.url).toBe(
    'https://github.com/anomalyco/opencode/releases/download/v2.4.3/opencode-windows-x64.zip',
  );
  expect(openCodePin.digest).toBe(
    '4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d',
  );
  expect(vendor.versionsFor('codex')).not.toContain('2.4.3');
  expect(vendor.versionsFor('opencode')).toEqual(['2.4.3']);
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    expect(() => vendor.release('2.4.3')).toThrow('unsupported');
  }
});

it('uses an independent executable pin, not an editable receipt, and never executes OpenCode', async () => {
  const original = vendor.release;
  const real = { ...openCodePin };
  const payload = Buffer.from('fixture');
  const compressed = deflateRawSync(payload);
  const header = Buffer.alloc(42);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(payload.length, 22);
  header.writeUInt16LE(12, 26);
  header.write(openCodePin.name, 30);
  const archive = Buffer.concat([header, compressed]);
  const pin = vi
    .spyOn(vendor, 'release')
    .mockImplementation((version) => (version === '2.4.3' ? openCodePin : original(version)));
  const chunks = vi.spyOn(vendor, 'openCodeChunks').mockImplementation(async function* () {
    yield archive.subarray(0, 23);
    yield archive.subarray(23);
  });
  const probes = vi.mocked(verify).mock.calls.length;
  try {
    Object.assign(openCodePin, {
      size: archive.length,
      executableSize: payload.length,
      compressedSize: compressed.length,
    });
    await expect(run('install', '2.4.3')).rejects.toThrow('archive integrity');
    chunks.mockImplementationOnce(async function* () {
      yield Buffer.concat([archive, Buffer.alloc(1)]);
    });
    await expect(run('install', '2.4.3')).rejects.toThrow('archive size');
    const abort = new AbortController();
    chunks.mockImplementationOnce(async function* () {
      yield archive.subarray(0, 20);
      abort.abort();
      yield archive.subarray(20);
    });
    await expect(run('install', '2.4.3', undefined, abort.signal)).rejects.toThrow();
    expect(await readdir(join(root, 'managed-opencode'))).toEqual([]);
    archive[30] = 47;
    openCodePin.digest = vendor.sha(archive);
    await expect(run('install', '2.4.3')).rejects.toThrow('archive format');
    archive[30] = header[30]!;
    openCodePin.digest = vendor.sha(archive);
    await expect(run('install', '2.4.3')).rejects.toThrow('executable integrity');
    expect(await readdir(join(root, 'managed-opencode'))).toEqual([]);
    openCodePin.executableSize = payload.length - 1;
    archive.writeUInt32LE(payload.length - 1, 22);
    openCodePin.digest = vendor.sha(archive);
    await expect(run('install', '2.4.3')).rejects.toThrow('executable size');
    expect(await readdir(join(root, 'managed-opencode'))).toEqual([]);
    openCodePin.executableSize = payload.length;
    archive.writeUInt32LE(payload.length, 22);
    openCodePin.digest = vendor.sha(archive);
    openCodePin.executableDigest = vendor.sha(payload);
    const path = await run('install', '2.4.3');
    expect(path).toBe(join(root, 'managed-opencode', '2.4.3', 'opencode.exe'));
    expect(await run('select', '2.4.3')).toBe(path);
    expect(await managedReleases(root, 'opencode')).toMatchObject([
      { version: '2.4.3', state: 'installed' },
    ]);
    await expect(
      run('remove', '2.4.3', async () => {
        throw Error('referenced');
      }),
    ).rejects.toThrow('referenced');
    const marker = join(path!, '..', 'receipt');
    const receipt = await readFile(marker, 'utf8');
    await writeFile(path!, 'foreign');
    await writeFile(
      marker,
      '2.4.3:' + openCodePin.digest + ':' + vendor.sha(Buffer.from('foreign')),
    );
    for (const action of ['select', 'repair', 'remove'] as const)
      await expect(run(action, '2.4.3')).rejects.toThrow('unowned');
    await writeFile(marker, receipt);
    expect(await run('repair', '2.4.3')).toBe(path);
    expect(await run('remove', '2.4.3')).toBeNull();
    expect(vi.mocked(verify)).toHaveBeenCalledTimes(probes);
  } finally {
    chunks.mockRestore();
    Object.assign(openCodePin, real);
    pin.mockRestore();
  }
});
