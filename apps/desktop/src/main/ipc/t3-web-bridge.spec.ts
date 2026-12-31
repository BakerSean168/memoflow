import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dialog, powerMonitor, safeStorage, shell } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindT3Web } from './t3-web-bridge';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    powerMonitor: new EventEmitter(),
    shell: { openExternal: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    safeStorage: {
      isAsyncEncryptionAvailable: vi.fn(async () => true),
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (raw: string) => Buffer.from(raw).reverse(),
      decryptStringAsync: async (raw: Buffer) => ({
        result: raw.reverse().toString(),
        shouldReEncrypt: false,
      }),
    },
  };
});
const roots: string[] = [];
const pages: EventEmitter[] = [];
afterEach(async () => {
  for (const page of pages.splice(0)) page.emit('destroyed');
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
});
async function fixture(storagePath?: string, opts: { stableOrigin?: boolean } = {}) {
  if (!storagePath) {
    storagePath = await mkdtemp(path.join(tmpdir(), 't3-web-'));
    roots.push(storagePath);
  }
  const origin = 'http://127.0.0.1:4001';
  const frame = { url: (opts.stableOrigin ? 'memoflow-t3://app' : origin) + '/' };
  const web = Object.assign(new EventEmitter(), {
    session: { storagePath },
    mainFrame: frame,
    getURL: () => frame.url,
    isDestroyed: () => false,
    ipc: { handle: vi.fn() },
    send: vi.fn(),
  });
  pages.push(web);
  const controller = new AbortController();
  const refresh = vi.fn(async () => {});
  const state = { current: true, active: true };
  const bearerToken = vi.fn(async () => 'bearer-token');
  bindT3Web(
    web as unknown as Electron.WebContents,
    { isDestroyed: () => false } as Electron.BrowserWindow,
    {
      signal: controller.signal,
      httpBaseUrl: origin,
      environmentId: 'host',
      closed: Promise.resolve(),
      close: vi.fn(),
      authenticate: vi.fn(),
      bearerToken,
    },
    () => state.current,
    () => state.active,
    refresh,
  );
  const handle = web.ipc.handle.mock.calls[0]![1];
  const invoke = (action: string, value?: unknown, senderFrame = frame) =>
    handle({ sender: web, senderFrame }, action, value);
  return { storagePath, web, invoke, frame, state, refresh, controller, bearerToken };
}

describe('T3 Web capabilities', () => {
  it('refreshes the cookie without returning a bootstrap token and rejects stale or foreign callers', async () => {
    const { invoke, frame, state, refresh, controller } = await fixture();
    expect(await invoke('getLocalEnvironmentBootstraps')).toBeNull();
    expect(await invoke('refreshSession', undefined, { ...frame })).toBeNull();
    const original = frame.url;
    frame.url = 'http://127.0.0.1:4002/';
    expect(await invoke('refreshSession')).toBeNull();
    frame.url = original;
    state.current = false;
    expect(await invoke('refreshSession')).toBeNull();
    state.current = true;
    expect(await invoke('refreshSession')).toBe(true);
    expect(await invoke('refreshSession')).toBe(false);
    controller.abort();
    expect(await invoke('refreshSession')).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('denies catalog access when the async provider is unavailable but keeps settings usable', async () => {
    const { invoke } = await fixture();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('provider failed'));
    await expect(invoke('setConnectionCatalog', '{}')).rejects.toThrow('T3 storage unavailable');
    await expect(invoke('getConnectionCatalog')).rejects.toThrow('T3 storage unavailable');
    expect(await invoke('setClientSettings', { language: 'zh' })).toBe(true);
  });
  it('keeps the origin marker per partition and isolates a same-port restart from other partitions', async () => {
    const first = await fixture(undefined, { stableOrigin: true });
    expect(await first.invoke('setClientSettings', { language: 'zh' })).toBe(true);
    await expect(
      first.invoke('getLocalEnvironmentBearerToken', undefined, first.frame),
    ).resolves.toBe('bearer-token');
    // Restarting on the very same backend port reuses the same partition; the
    // other Profile's partition stays separate (settings and catalog do not leak).
    const samePort = await fixture(first.storagePath, { stableOrigin: true });
    expect(await samePort.invoke('getClientSettings')).toEqual({ language: 'zh' });
    const other = await fixture(undefined, { stableOrigin: true });
    expect(await other.invoke('getClientSettings')).toBeNull();
    expect(await other.invoke('getConnectionCatalog')).toBeNull();
  });

  it('keeps the legacy loopback origin working through the bridge for its last load', async () => {
    const { invoke } = await fixture();
    expect(await invoke('getLocalEnvironmentBearerToken')).toBe('bearer-token');
    expect(await invoke('refreshSession')).toBe(true);
  });

  it('keeps settings and protected catalogs in the owning partition across view recreation', async () => {
    const first = await fixture();
    const raw = JSON.stringify({ credentials: ['test-only'] });
    await first.invoke('setConnectionCatalog', raw);
    await first.invoke('setClientSettings', { language: 'zh' });
    expect(await readFile(path.join(first.storagePath, 't3-catalog.enc'), 'utf8')).not.toContain(
      'test-only',
    );
    const restarted = await fixture(first.storagePath);
    expect(await restarted.invoke('getConnectionCatalog')).toBe(raw);
    expect(await restarted.invoke('getClientSettings')).toEqual({
      language: 'zh',
    });
    const other = await fixture();
    expect(await other.invoke('getConnectionCatalog')).toBeNull();
    expect(await other.invoke('getClientSettings')).toBeNull();
  });
  it('serves the stable frontend origin and mints a bearer token for it (#1984)', async () => {
    const { invoke, frame, bearerToken, refresh } = await fixture(undefined, {
      stableOrigin: true,
    });
    // The stable-origin page may use the bridge and mint a bearer token.
    expect(await invoke('getLocalEnvironmentBearerToken')).toBe('bearer-token');
    expect(bearerToken).toHaveBeenCalledOnce();
    expect(await invoke('refreshSession')).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
    // A foreign origin (neither the stable scheme nor the backend) is rejected.
    frame.url = 'https://evil.example/';
    expect(await invoke('getLocalEnvironmentBearerToken')).toBeNull();
    expect(await invoke('refreshSession')).toBeNull();
  });

  it('rejects a stable-origin page that navigates to a backend API path', async () => {
    const { invoke, frame, bearerToken } = await fixture(undefined, { stableOrigin: true });
    frame.url = 'memoflow-t3://app/api/auth/session';
    expect(await invoke('getLocalEnvironmentBearerToken')).toBeNull();
    expect(await invoke('getClientSettings')).toBeNull();
    expect(bearerToken).not.toHaveBeenCalled();
  });

  it('serves the built Vite assets through the scheme but keeps privileged IPC off asset documents', async () => {
    // The page itself is the stable origin; its assets are requested through
    // the same scheme. Only the document may use the bridge.
    const { invoke, frame, bearerToken } = await fixture(undefined, { stableOrigin: true });
    expect(await invoke('getLocalEnvironmentBearerToken')).toBe('bearer-token');
    frame.url = 'memoflow-t3://app/assets/index-Cx3bJ9kq.js';
    expect(await invoke('getLocalEnvironmentBearerToken')).toBeNull();
    expect(await invoke('getClientSettings')).toBeNull();
    expect(await invoke('refreshSession')).toBeNull();
    expect(bearerToken).toHaveBeenCalledTimes(1);
  });

  it('separates a missing bearer source from a failed mint and still reaches the page', async () => {
    // A page that is still hidden may ask for the primary bearer while the view
    // is not yet shown; the hidden gate must not mask a working token.
    const hidden = await fixture(undefined, { stableOrigin: true });
    hidden.state.active = false;
    expect(await hidden.invoke('getLocalEnvironmentBearerToken')).toBe('bearer-token');
    expect(await hidden.invoke('openExternal', 'https://example.com')).toBeNull();
    // A failed mint is reported as "no bearer" to the page, and the missing
    // source too: the T3 client then treats it as browser mode, not a hard
    // auth failure.
    const failedMint = await fixture(undefined, { stableOrigin: true });
    failedMint.bearerToken.mockRejectedValueOnce(new Error('mint failed'));
    expect(await failedMint.invoke('getLocalEnvironmentBearerToken')).toBeNull();
    const missingSource = await fixture(undefined, { stableOrigin: true });
    missingSource.bearerToken.mockResolvedValueOnce(null);
    expect(await missingSource.invoke('getLocalEnvironmentBearerToken')).toBeNull();
  });

  it('rejects an IPC from a frame other than the main frame and from a page on another origin', async () => {
    const { invoke, frame, web, bearerToken } = await fixture(undefined, {
      stableOrigin: true,
    });
    expect(await invoke('getLocalEnvironmentBearerToken', undefined, { ...frame })).toBeNull();
    expect(await invoke('getLocalEnvironmentBearerToken', undefined, null as never)).toBeNull();
    frame.url = 'memoflow-t3://other/';
    expect(await invoke('getLocalEnvironmentBearerToken')).toBeNull();
    frame.url = 'memoflow-t3://app/';
    expect(await invoke('getLocalEnvironmentBearerToken', undefined, web.mainFrame)).toBe(
      'bearer-token',
    );
    expect(bearerToken).toHaveBeenCalledTimes(1);
  });

  it('limits visible actions and discards late dialog results after a switch', async () => {
    const { invoke, state, web } = await fixture();
    state.active = false;
    await invoke('openExternal', 'https://example.com');
    state.active = true;
    await invoke('openExternal', 'file:///secret');
    await invoke('openExternal', 'https://user:pass@example.com');
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(
      await invoke('startFileDrag', {
        environmentId: 'remote',
        path: '/secret',
      }),
    ).toBe(false);
    powerMonitor.emit('resume');
    expect(web.send).toHaveBeenCalledWith('memoflow:t3-resume');
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/selected'],
    });
    const result = invoke('pickFolder');
    state.current = false;
    expect(await result).toBeNull();
    powerMonitor.emit('resume');
    expect(web.send).toHaveBeenCalledTimes(1);
  });
});
