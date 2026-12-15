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
  const { registerManagedCodex } = await import('./provider-installation-gate');
  await import('../../preload/preload');
  const bridge = shell.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  let single = true;
  let idle = true;
  const rows: { record_json: string }[] = [];
  shell.database.mockReturnValue({
    writeTransaction: (fn: (tx: unknown) => Promise<void>) => fn({ getAll: async () => rows }),
  });
  shell.confirm.mockResolvedValue({ response: 1 });
  registerManagedCodex(
    root,
    () => ({ webContents: sender }) as unknown as import('electron').BrowserWindow,
    () => 'profile',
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
  await expect(bridge.invoke(channel + ':unknown')).rejects.toThrow('not allowed');
  expect(shell.invoke).not.toHaveBeenCalled();
  const invoke = (action: string) => bridge.invoke(channel, { action, version: '0.177.3' });
  event.senderFrame = {};
  expect((await invoke('install')).ok).toBe(false);
  event.senderFrame = sender.mainFrame;
  const {
    data: { path },
  } = await invoke('install');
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
