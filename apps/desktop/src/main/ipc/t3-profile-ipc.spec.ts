import { runInNewContext } from 'node:vm';
import { workspaceWindows } from '../runtime/t3-workspace-tabs';
import { EventEmitter } from 'node:events';
import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import {
  clipBounds,
  READINESS_STABLE_MS,
  registerT3ProfileIpc,
  t3ProfilePartition,
  workspaceReadinessScript,
} from './t3-profile-ipc';

let viewConfigs: Array<{ partition?: string }> = [];
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}) },
  WebContentsView: class {
    setVisible = vi.fn();
    setBounds = vi.fn();
    webContents: ReturnType<typeof createPageWebContents>;
    constructor(options?: { webPreferences?: { partition?: string } }) {
      viewConfigs.push(options?.webPreferences ?? {});
      this.webContents = createPageWebContents(currentSession);
    }
  },
}));
let pageId = 0;
let currentSession: ReturnType<typeof createSession> | undefined;
function createPageWebContents(session: ReturnType<typeof createSession>) {
  return Object.assign(new EventEmitter(), {
    id: ++pageId,
    mainFrame: { url: 'http://127.0.0.1:4001/settings/providers' },
    setWindowOpenHandler: vi.fn(),
    getURL: vi.fn(() => 'http://127.0.0.1:4001/settings/providers'),
    // Every page of one view shares its Profile partition's session.
    session,
    ipc: { handle: vi.fn() },
    isDestroyed: () => false,
    close: vi.fn(),
    loadURL: vi.fn(),
    insertCSS: vi.fn(),
    capturePage: vi.fn(async () => ({
      isEmpty: () => false,
      toDataURL: () => 'data:image/png;base64,AA==',
    })),
    executeJavaScript: vi.fn(async () => ({ ready: true, state: 'laid-out', samples: 8 })),
  });
}
function createSession() {
  const listeners: Array<{ filter: unknown; listener: (details: unknown) => void }> = [];
  return {
    webRequest: {
      onCompleted: vi.fn((filter: unknown, listener?: (details: unknown) => void) => {
        listeners.length = 0;
        if (!listener) return;
        listeners.push({ filter, listener });
      }),
    },
    /** Simulates Chromium completing a request for one of the view's pages. */
    complete(web: { id: number }, url: string, statusCode: number) {
      for (const { listener } of listeners)
        listener({
          url,
          statusCode,
          webContentsId: web.id,
          webContents: web,
          resourceType: 'webSocket',
        });
    },
    listenerCount: () => listeners.length,
  };
}
function fixture(ready = true) {
  const mainFrame = {};
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    executeJavaScript: vi.fn(),
    getZoomFactor: () => 1,
    send: vi.fn(),
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 900, height: 600 }),
  });
  const controller = new AbortController();
  const connection = {
    environmentId: 'local',
    httpBaseUrl: 'http://127.0.0.1:4001',
    signal: controller.signal,
    closed: Promise.resolve(),
    close: vi.fn(),
    authenticate: vi.fn(async () => {}),
  };
  const profiles = {
    getCurrentIdentityId: () => 'owner',
    getActiveProfileId: () => 'p_A',
    getProfileGeneration: vi.fn(() => 1),
    openT3Session: vi.fn(async () => connection),
  };
  const session = createSession();
  currentSession = session;
  vi.mocked(ipcMain.handle).mockClear();
  vi.mocked(shell.openExternal).mockClear();
  viewConfigs = [];
  registerT3ProfileIpc(profiles, () => (ready ? (owner as unknown as BrowserWindow) : null));
  const [channel, handle] = vi.mocked(ipcMain.handle).mock.calls[0]!;
  expect(channel).toBe(AIChannels.T3_VIEW);
  const layout = {
    profileId: 'p_A',
    surface: 'chat',
    bounds: { x: 10, y: 50, width: 620, height: 600 },
  };
  const send = (overrides = {}, senderFrame = mainFrame) =>
    handle({ sender, senderFrame } as unknown as IpcMainInvokeEvent, { ...layout, ...overrides });
  return {
    send,
    controller,
    connection,
    profiles,
    sender,
    session,
    owner,
    mainFrame,
    pages: owner.contentView.addChildView.mock.calls,
  };
}
function fakeClock() {
  let now = 0;
  let sequence = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; sequence: number; run: () => void }>();
  return {
    now: () => now,
    setTimeout(run: () => void, delay = 0) {
      const id = ++nextId;
      timers.set(id, { at: now + delay, sequence: sequence++, run });
      return id;
    },
    clearTimeout(id?: number) {
      if (id !== undefined) timers.delete(id);
    },
    async drain(limit = 2_000) {
      for (let step = 0; step < limit; step += 1) {
        const due = [...timers.entries()].sort(
          (left, right) => left[1].at - right[1].at || left[1].sequence - right[1].sequence,
        )[0];
        if (!due) return;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await Promise.resolve();
      }
    },
  };
}

type ReadinessOutcome = { ready: boolean; state: string; samples: number };

/**
 * The fake page DOM the readiness gate runs against: a workspace mount that
 * reports one box per sample, inside a document of the given viewport size.
 */
function readinessContext(
  samples: Array<{ width: number; height: number } | null>,
  viewport = { clientWidth: 900, clientHeight: 640 },
  setters?: {
    setTimeout: (run: () => void, delay?: number) => number;
    clearTimeout: (id?: number) => void;
  },
) {
  let index = 0;
  return {
    document: {
      getElementById: () => null,
      documentElement: viewport,
      querySelector: () => {
        const sample = samples[Math.min(index, samples.length - 1)] ?? null;
        index += 1;
        return sample
          ? {
              isConnected: true,
              getClientRects: () => [sample],
              getBoundingClientRect: () => sample,
            }
          : null;
      },
    },
    setTimeout: setters?.setTimeout ?? setTimeout,
    clearTimeout: setters?.clearTimeout ?? clearTimeout,
  };
}

/**
 * Drives the real page-side readiness script — the exact string `prepare()`
 * evaluates, including its self-invocation — against a fake DOM whose workspace
 * mount reports the given boxes, one per sample.
 */
async function runReadiness(
  samples: Array<{ width: number; height: number } | null>,
  viewport = { clientWidth: 900, clientHeight: 640 },
) {
  const clock = fakeClock();
  const promise = runInNewContext(
    workspaceReadinessScript('[data-workspace-area="settings"]'),
    readinessContext(samples, viewport, clock),
  ) as Promise<ReadinessOutcome>;
  let outcome: ReadinessOutcome | undefined;
  void promise.then(
    (value) => {
      outcome ??= value;
    },
    () => {
      outcome ??= { ready: false, state: 'rejected', samples: 0 };
    },
  );
  await clock.drain();
  if (outcome === undefined) throw new Error('readiness probe did not settle');
  return { ...outcome, elapsed: clock.now() };
}
describe('T3 native view', () => {
  it('reports a pending main window without opening a session', async () => {
    const { send, profiles } = fixture(false);
    expect(await send()).toMatchObject({ ok: false, error: { code: 'T3_WINDOW_PENDING' } });
    expect(profiles.openT3Session).not.toHaveBeenCalled();
  });
  it('distinguishes startup and view failures without forwarding exception details', async () => {
    const { send, profiles, connection } = fixture();
    profiles.openT3Session.mockRejectedValueOnce(new Error('private path'));
    const startup = await send();
    expect(startup).toMatchObject({ ok: false, error: { stage: 'session' } });
    expect(JSON.stringify(startup)).not.toContain('private path');
    connection.authenticate.mockRejectedValueOnce(new Error('private data'));
    const view = await send();
    expect(view).toMatchObject({ ok: false, error: { stage: 'view' } });
    expect(JSON.stringify(view)).not.toContain('private data');
    expect((await send()).ok).toBe(true);
  });
  it('clips zoomed content to the window', () => {
    expect(
      clipBounds({ x: 10, y: 20, width: 400, height: 300 }, 1.5, {
        x: 0,
        y: 0,
        width: 500,
        height: 400,
      }),
    ).toEqual({ x: 15, y: 30, width: 485, height: 370 });
  });
  it('rejects a foreign frame, wrong profile or arbitrary URL before startup', async () => {
    const { send, profiles } = fixture();
    for (const reply of [
      await send({}, {}),
      await send({ profileId: 'p_B' }),
      await send({ surface: 'https://example.org' }),
      await send({ url: 'file:///x' }),
    ])
      expect(reply.ok).toBe(false);
    expect(profiles.openT3Session).not.toHaveBeenCalled();
  });
  it('opens chat only on demand without disturbing settings and reuses it after hiding', async () => {
    const { send, pages, profiles } = fixture();
    expect((await send({ bounds: null, preload: true })).ok).toBe(false);
    expect((await send({ bounds: null })).ok).toBe(true);
    expect(profiles.openT3Session).not.toHaveBeenCalled();
    expect(pages).toHaveLength(0);
    await send({ surface: 'tools' });
    await send({ bounds: null });
    expect(pages).toHaveLength(1);
    expect(pages[0]![0].setVisible).toHaveBeenLastCalledWith(true);
    await send();
    const chat = pages[1]![0];
    await send({ bounds: null });
    expect(chat.setVisible).toHaveBeenLastCalledWith(false);
    await send();
    expect(pages).toHaveLength(2);
    expect(chat.webContents.loadURL).toHaveBeenCalledOnce();
    expect(chat.webContents.executeJavaScript).toHaveBeenCalledOnce();
    expect(chat.setVisible).toHaveBeenLastCalledWith(true);
  });
  it('applies the MemoFlow language before showing T3 and updates a reused page', async () => {
    const { send, pages } = fixture();
    await send({ language: 'zh' });
    const chat = pages[0]![0];
    expect(chat.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('const language = "zh"'),
    );
    expect(chat.setVisible).toHaveBeenLastCalledWith(true);
    await send({ language: 'en' });
    expect(chat.webContents.executeJavaScript).toHaveBeenLastCalledWith(
      expect.stringContaining('const language = "en"'),
    );
    expect(pages).toHaveLength(1);
  });
  it('migrates matching-language settings and restores them on a new origin', async () => {
    const { send, pages } = fixture();
    await send({ language: 'zh' });
    const script = pages[0]![0].webContents.executeJavaScript.mock.calls.find(([code]: [string]) =>
      code.includes('const language ='),
    )![0];
    const settings = { language: 'zh', theme: 'dark' };
    const setClientSettings = vi.fn();
    const storage = {
      getItem: vi.fn().mockReturnValueOnce(JSON.stringify(settings)),
      setItem: vi.fn(),
    };
    const window = {
      memoFlowT3: {
        getClientSettings: vi.fn().mockReturnValueOnce(null).mockReturnValue(settings),
        setClientSettings,
      },
      dispatchEvent: vi.fn(),
    };
    await runInNewContext(script, { window, localStorage: storage, CustomEvent: class {} });
    expect(setClientSettings).toHaveBeenCalledWith(settings);
    await runInNewContext(script, { window, localStorage: storage, CustomEvent: class {} });
    expect(setClientSettings).toHaveBeenCalledOnce();
    expect(storage.setItem).toHaveBeenCalledWith(
      't3code:client-settings:v1',
      JSON.stringify(settings),
    );
  });
  it('temporarily covers chat without reloading or hiding a newer request', async () => {
    const { send, pages } = fixture();
    await send();
    const chat = pages[0]![0];
    const cover = { bounds: null, captureOnly: true };
    expect(await send(cover)).toMatchObject({ ok: true, data: 'data:image/png;base64,AA==' });
    expect(chat.setVisible).toHaveBeenLastCalledWith(true);
    await send({ bounds: null });
    expect(chat.setVisible).toHaveBeenLastCalledWith(false);
    await send();
    const pending = send(cover);
    await send();
    expect((await pending).ok).toBe(false);
    expect(chat.setVisible).toHaveBeenLastCalledWith(true);
    expect(chat.webContents.loadURL).toHaveBeenCalledOnce();
  });
  it('retains chat across focus and settings, closes pages on lock', async () => {
    const { send, controller, connection, pages } = fixture();
    expect((await send()).ok).toBe(true);
    const chat = pages[0]![0];
    await send({ bounds: null });
    expect(chat.setVisible).toHaveBeenLastCalledWith(false);
    await send({ surface: 'providers' });
    expect(pages[1]![0].webContents.loadURL).toHaveBeenCalledWith(
      connection.httpBaseUrl + '/settings/providers',
    );
    await send({ surface: 'tools' });
    await send({ surface: 'providers', bounds: null });
    expect(pages[2]![0].setVisible).toHaveBeenLastCalledWith(true);
    await send();
    expect(chat.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(connection.authenticate).toHaveBeenCalledTimes(1);
    controller.abort();
    for (const [page] of pages) expect(page.webContents.close).toHaveBeenCalledOnce();
  });
  it('keeps T3 settings pages native instead of bouncing back to a chat draft', async () => {
    const { send, pages } = fixture();
    await send();
    await send({ surface: 'providers' });
    // Settings are no longer intercepted at the history level: no in-page
    // navigation listener is attached and chat is not reloaded or restored.
    expect(pages[1]![0].webContents.listeners('did-navigate-in-page')).toEqual([]);
    await send();
    expect(pages[0]![0].webContents.loadURL).toHaveBeenCalledTimes(1);
  });
  it('opens the native T3 settings page without shell chrome suppression', async () => {
    const { send, pages, connection, sender } = fixture();
    await send();
    const chat = pages[0]![0];
    expect(chat.webContents.insertCSS).toHaveBeenCalledTimes(1);
    await send({ surface: 'providers' });
    const providers = pages[1]![0];
    expect(chat.webContents.insertCSS.mock.calls[0]![0]).not.toContain('settings-nav');
    expect(providers.webContents.insertCSS).not.toHaveBeenCalled();
    expect(providers.webContents.loadURL).toHaveBeenCalledWith(
      connection.httpBaseUrl + '/settings/providers',
    );
    expect(sender.send).not.toHaveBeenCalledWith('ai:t3:settings', expect.anything());
  });
  it('persists the T3 session partition per Profile across views and restarts', async () => {
    expect(t3ProfilePartition('p_A')).toBe('persist:t3-profile-p_A');
    expect(t3ProfilePartition('p_A')).not.toBe(t3ProfilePartition('p_B'));
    for (const profileId of ['p_A', 'p_B', 'p-1_w']) {
      // Profile ids are [a-zA-Z0-9_-]+; the Electron partition id keeps that charset.
      expect(profileId).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(t3ProfilePartition(profileId)).toMatch(/^persist:t3-profile-[a-zA-Z0-9_-]+$/);
      expect(t3ProfilePartition(profileId)).not.toBe(`persist:profile-${profileId}`);
    }
    // Every page of one Profile shares the persisted partition.
    const first = fixture();
    await first.send();
    await first.send({ surface: 'providers' });
    expect(viewConfigs.map((config) => config.partition)).toEqual([
      'persist:t3-profile-p_A',
      'persist:t3-profile-p_A',
    ]);
    // Tearing the view down (Profile switch/lock) and mounting a fresh one on a
    // restarted window keeps resolving the same Profile partition.
    first.controller.abort();
    vi.mocked(ipcMain.handle).mockClear();
    const restartedConnection = new AbortController();
    registerT3ProfileIpc(
      {
        getCurrentIdentityId: () => 'owner',
        getActiveProfileId: () => 'p_A',
        getProfileGeneration: () => 1,
        openT3Session: vi.fn(async () => ({
          ...first.connection,
          signal: restartedConnection.signal,
          authenticate: vi.fn(async () => {}),
        })),
      } as never,
      () => first.owner as unknown as BrowserWindow,
    );
    const [, restarted] = vi.mocked(ipcMain.handle).mock.calls[0]!;
    expect(
      await restarted(
        { sender: first.sender, senderFrame: first.mainFrame } as unknown as IpcMainInvokeEvent,
        {
          profileId: 'p_A',
          surface: 'chat',
          bounds: { x: 10, y: 50, width: 620, height: 600 },
        },
      ),
    ).toMatchObject({ ok: true });
    expect(viewConfigs.slice(2).map((config) => config.partition)).toEqual([
      'persist:t3-profile-p_A',
    ]);
    restartedConnection.abort();
    // The page partition never aliases the local window partition
    // (`persist:profile-*`), so a Profile's main-window data and its T3 data
    // stay disjoint.
    expect(viewConfigs.every((config) => !config.partition?.startsWith('persist:profile-'))).toBe(
      true,
    );
  });
  it('hands off the first HTTPS navigation from the upstream reserved tab', async () => {
    const { send, pages } = fixture();
    await send({ surface: 'providers' });
    const web = pages[0]![0].webContents;
    const open = web.setWindowOpenHandler.mock.calls[0][0];
    const request = open({ url: 'about:blank' });
    expect(request.action).toBe('allow');
    const tab = request.createWindow({});
    const url = 'https://provider.example/sign-in?state=abc%2B123';
    const preventDefault = vi.fn();
    await send({ surface: 'providers', bounds: { x: 1, y: 1, width: 400, height: 300 } });
    tab.emit('will-frame-navigate', { url, isMainFrame: false, preventDefault });
    expect(shell.openExternal).not.toHaveBeenCalled();
    tab.emit('will-frame-navigate', { url, isMainFrame: true, preventDefault });
    tab.emit('will-frame-navigate', { url, isMainFrame: true, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(3);
    expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(url);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(tab.close).toHaveBeenCalledOnce();
    expect(pages).toHaveLength(1);
  });
  it('blocks unsafe links, form posts, redirects and foreign source pages', async () => {
    const { send, pages } = fixture();
    await send({ surface: 'tools' });
    const web = pages[0]![0].webContents;
    const open = web.setWindowOpenHandler.mock.calls[0][0];
    const url = 'https://provider.example/auth';
    for (const target of [
      'http://127.0.0.1:4001',
      'https://user:password@provider.example/',
      'file:///x',
      'javascript:alert(1)',
      'invalid',
    ])
      expect(open({ url: target }).action).toBe('deny');
    expect(open({ url, postBody: {} }).action).toBe('deny');
    const preventDefault = vi.fn();
    web.emit('will-redirect', { preventDefault }, url);
    web.emit('will-navigate', { preventDefault }, url);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    web.getURL.mockReturnValueOnce('https://other.example');
    expect(open({ url }).action).toBe('deny');
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(open({ url }).action).toBe('deny');
    expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });
  it('cancels reserved tabs and rejects stale actions after hide, switch or lock', async () => {
    const { send, pages, profiles, controller } = fixture();
    await send();
    const web = pages[0]![0].webContents;
    const open = web.setWindowOpenHandler.mock.calls[0][0];
    const url = 'https://provider.example/auth';
    const tab = open({ url: 'about:blank' }).createWindow({});
    await send({ bounds: null });
    expect(tab.close).toHaveBeenCalledOnce();
    expect(open({ url }).action).toBe('deny');
    await send();
    tab.emit('will-frame-navigate', { url, isMainFrame: true, preventDefault: vi.fn() });
    const pending = open({ url: 'about:blank' }).createWindow({});
    profiles.getProfileGeneration.mockReturnValue(2);
    expect(open({ url: 'about:blank' }).action).toBe('deny');
    expect(open({ url }).action).toBe('deny');
    controller.abort();
    expect(pending.close).toHaveBeenCalledOnce();
    expect(open({ url }).action).toBe('deny');
    expect(shell.openExternal).not.toHaveBeenCalled();
  });
  it.each(['tools', 'chat'] as const)(
    'does not recreate %s when locked during authentication',
    async (surface) => {
      const { send, connection, controller, pages } = fixture();
      connection.authenticate.mockImplementationOnce(async () => controller.abort());
      expect(await send({ surface })).toMatchObject({
        ok: false,
        error: { code: 'PROFILE_CHANGED' },
      });
      expect(pages).toHaveLength(1);
      const page = pages[0]![0];
      expect(page.webContents.close).toHaveBeenCalledOnce();
      expect(page.webContents.loadURL).not.toHaveBeenCalled();
      expect(page.setVisible).not.toHaveBeenCalledWith(true);
    },
  );

  it('drops the old Tools page before loading it if the account changes during sign-in', async () => {
    const { send, connection, profiles, pages } = fixture();
    connection.authenticate.mockImplementationOnce(async () => {
      profiles.getProfileGeneration.mockReturnValue(2);
    });
    expect((await send({ surface: 'tools' })).ok).toBe(false);
    expect(pages[0]![0].webContents.loadURL).not.toHaveBeenCalled();
    expect(pages[0]![0].webContents.close).toHaveBeenCalledOnce();
  });

  it('drops a launch after switching accounts', async () => {
    const { send, profiles, pages } = fixture();
    const result = send();
    profiles.getProfileGeneration.mockReturnValue(2);
    expect((await result).ok).toBe(false);
    expect(pages).toHaveLength(0);
  });
  it('re-authenticates once when the T3 session cookie is cleared and /ws returns 401', async () => {
    const { send, pages, session, connection } = fixture();
    await send();
    const web = pages[0]![0].webContents;
    expect(session.webRequest.onCompleted).toHaveBeenCalledWith(
      { urls: [connection.httpBaseUrl + '/*'] },
      expect.any(Function),
    );
    expect(connection.authenticate).toHaveBeenCalledOnce();
    const recovered = Promise.withResolvers<void>();
    connection.authenticate.mockReturnValueOnce(recovered.promise);
    // The socket and the API calls it depends on all reject the cleared cookie.
    session.complete(web, connection.httpBaseUrl + '/ws', 401);
    session.complete(web, connection.httpBaseUrl + '/api/auth/session', 401);
    expect(connection.authenticate).toHaveBeenCalledTimes(2);
    recovered.resolve();
    await Promise.resolve();
    // A later 401 on the recovered session starts a fresh, single refresh.
    connection.authenticate.mockResolvedValueOnce(undefined);
    session.complete(web, connection.httpBaseUrl + '/ws', 401);
    expect(connection.authenticate).toHaveBeenCalledTimes(3);
  });
  it('ignores 401s that are not T3 auth traffic or do not belong to this view', async () => {
    const { send, pages, session, connection } = fixture();
    await send({ surface: 'providers' });
    const web = pages[0]![0].webContents;
    for (const [url, status] of [
      ['http://127.0.0.1:4001/settings/providers', 401],
      ['http://127.0.0.1:4001/ws', 200],
      ['http://127.0.0.1:4001/api/auth/session', 500],
      ['https://other.example/ws', 401],
      ['http://127.0.0.1:4001/ws', 204],
    ] as const)
      session.complete(web, url, status);
    session.complete({ id: 999 } as never, 'http://127.0.0.1:4001/ws', 401);
    expect(connection.authenticate).toHaveBeenCalledOnce();
    expect(session.listenerCount()).toBe(1);
  });
  it('backs off re-authentication instead of storming a failing session', async () => {
    vi.useFakeTimers();
    try {
      const { send, pages, session, connection } = fixture();
      await send();
      const web = pages[0]![0].webContents;
      connection.authenticate.mockRejectedValue(new Error('T3 session unavailable'));
      session.complete(web, connection.httpBaseUrl + '/ws', 401);
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.authenticate).toHaveBeenCalledTimes(2);
      const refresh = web.ipc.handle.mock.calls.find(([name]) => name === 'memoflow:t3-web')![1];
      await expect(
        refresh({ sender: web, senderFrame: web.mainFrame }, 'refreshSession'),
      ).resolves.toBeFalsy();
      // Further 401s during the backoff window are collapsed into the pending retry.
      session.complete(web, connection.httpBaseUrl + '/ws', 401);
      session.complete(web, connection.httpBaseUrl + '/api/auth/session', 401);
      await vi.advanceTimersByTimeAsync(249);
      expect(connection.authenticate).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.authenticate).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(connection.authenticate).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(2500);
      expect(connection.authenticate).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(5000);
      expect(connection.authenticate).toHaveBeenCalledTimes(6);
      // After the bounded schedule the retry drops to the cooldown ceiling.
      await vi.advanceTimersByTimeAsync(29_999);
      expect(connection.authenticate).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.authenticate).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });
  it('stops re-authentication and reports the failure once the backoff is exhausted', async () => {
    vi.useFakeTimers();
    try {
      const { send, pages, session, connection } = fixture();
      await send();
      const web = pages[0]![0].webContents;
      connection.authenticate.mockRejectedValue(new Error('T3 session unavailable'));
      session.complete(web, connection.httpBaseUrl + '/ws', 401);
      await vi.advanceTimersByTimeAsync(3750);
      expect(connection.authenticate).toHaveBeenCalledTimes(5);
      expect(await send()).toMatchObject({
        ok: false,
        error: { code: 'T3_UNAVAILABLE', stage: 'auth' },
      });
      // The user's retry starts a fresh refresh instead of staying wedged.
      connection.authenticate.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await send()).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });
  it('invalidates the old view callbacks on Profile switch and aborts pending refreshes', async () => {
    const { send, pages, session, connection, controller } = fixture();
    await send();
    const chat = pages[0]![0].webContents;
    const switched = Promise.withResolvers<void>();
    connection.authenticate.mockReturnValueOnce(switched.promise);
    session.complete(chat, connection.httpBaseUrl + '/ws', 401);
    expect(connection.authenticate).toHaveBeenCalledTimes(2);
    // The view is destroyed with the Profile; a late 401 and the in-flight
    // refresh must neither re-authenticate nor outlive the old view.
    controller.abort();
    expect(session.listenerCount()).toBe(0);
    session.complete(chat, connection.httpBaseUrl + '/ws', 401);
    expect(connection.authenticate).toHaveBeenCalledTimes(2);
    switched.resolve();
    await Promise.resolve();
    expect(chat.close).toHaveBeenCalledOnce();
    // The old session is aborted, so the next send must not reuse it or refresh
    // against its dead connection; it is denied until a fresh session is opened.
    connection.authenticate.mockResolvedValue(undefined);
    expect((await send()).ok).toBe(false);
    expect(connection.authenticate).toHaveBeenCalledTimes(2);
  });
  it('requires a mounted, laid-out workspace before showing the native view', async () => {
    // The embedded SPA re-renders after its bootstrap, so a one-shot observer
    // latches on the first moment the workspace node exists and shows the view
    // over a document that immediately drops it again (#1929).
    expect((await runReadiness([{ width: 900, height: 640 }, null])).ready).toBe(false);
    // Same trap when the mount survives a few samples and is dropped later:
    // agreeing samples alone are not enough, the mount has to hold.
    expect(
      (
        await runReadiness([
          { width: 900, height: 640 },
          { width: 900, height: 640 },
          { width: 900, height: 640 },
          null,
        ])
      ).ready,
    ).toBe(false);
    // A mounted but collapsed workspace must not count as ready either: the
    // native view would be positioned over a zero-size slot.
    expect((await runReadiness([{ width: 0, height: 640 }])).ready).toBe(false);
    const stable = await runReadiness([
      { width: 900, height: 640 },
      { width: 900, height: 640 },
    ]);
    expect(stable.ready).toBe(true);
    expect(stable.state).toBe('laid-out');
    expect(stable.elapsed).toBeGreaterThanOrEqual(READINESS_STABLE_MS);
    // A hidden view may report no document size at all. The box is unmeasurable
    // there and must not be mistaken for a collapsed workspace; the attached,
    // laid-out mount is the only evidence available before the view is shown.
    const hidden = await runReadiness([{ width: 0, height: 0 }], {
      clientWidth: 0,
      clientHeight: 0,
    });
    expect(hidden.ready).toBe(true);
    expect(hidden.state).toBe('unmeasured');
  });
  it('runs the readiness gate it builds for the page', () => {
    // #1931 shipped `(() => { ... })`: the gate was only *defined*, so
    // `executeJavaScript` could not return it, `prepare()` threw and no native
    // surface was ever shown on any platform (Nightly run 52002636895).
    const gate = runInNewContext(
      workspaceReadinessScript('[data-workspace-area="settings"]'),
      readinessContext([{ width: 900, height: 640 }], undefined, fakeClock()),
    ) as { then?: unknown };
    expect(typeof gate.then).toBe('function');
  });
  it('sizes the hidden native view to its slot before waiting for the workspace', async () => {
    // The gate measures the workspace node, so the still-hidden view has to
    // occupy the slot it will be shown in: an unsized view has a 0×0 document,
    // where every box measures zero.
    const { send, pages } = fixture();
    await send({ surface: 'providers' });
    const page = pages[0]![0];
    expect(page.setBounds.mock.calls[0]![0]).toEqual({ x: 10, y: 50, width: 620, height: 550 });
    expect(page.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      page.webContents.executeJavaScript.mock.invocationCallOrder[0]!,
    );
  });
  it('reports a wedged or crashed T3 renderer for the surface that owns it', async () => {
    const { send, pages } = fixture();
    await send({ surface: 'providers' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const web = pages[0]![0].webContents;
    // A T3 document that dies or stops responding is a separate renderer from
    // the shell: without these events the only symptom is a surface that never
    // appears, which is what made #1929 indistinguishable from a slow load.
    web.emit('unresponsive');
    web.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    web.emit('responsive');
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[t3-profile] T3 renderer unresponsive',
      '[t3-profile] T3 renderer exited',
      '[t3-profile] T3 renderer responsive again',
    ]);
    expect(warn.mock.calls[1]![1]).toMatchObject({ surface: 'providers', reason: 'crashed' });
    warn.mockRestore();
  });
});

it('limits reference requests to the active chat frame and drops replies after a Profile change', async () => {
  const { send, pages, sender, profiles } = fixture();
  await send();
  const web = pages[0]![0].webContents;
  const handle = web.ipc.handle.mock.calls.find(([name]) => name === 'memoflow:t3-references')![1];
  web.mainFrame = {};
  const event = { sender: web, senderFrame: web.mainFrame };
  const key = { kind: 'goal', id: 'g-1' };
  const refs = [{ ...key, name: '完成产品发布', source: 'tab' }];
  const request = { action: 'resolve', keys: [key] };
  expect(await handle({ ...event, senderFrame: {} }, request)).toBeNull();
  expect(await handle(event, { ...request, profileId: 'p_B' })).toBeNull();
  expect(sender.executeJavaScript).not.toHaveBeenCalled();
  sender.executeJavaScript
    .mockResolvedValueOnce(refs)
    .mockResolvedValueOnce([{ ...refs[0], body: 'private' }])
    .mockResolvedValueOnce([{ ...refs[0], id: 'other' }]);
  expect(await handle(event, request)).toEqual(refs);
  expect(await handle(event, request)).toBeNull();
  expect(await handle(event, request)).toBeNull();
  sender.executeJavaScript.mockResolvedValueOnce(refs);
  const pending = handle(event, request);
  profiles.getProfileGeneration.mockReturnValue(2);
  expect(await pending).toBeNull();
  expect(await handle(event, request)).toBeNull();
});

it('binds workspace keys to the active local chat only', async () => {
  const { send, pages, connection, sender, controller } = fixture();
  await send();
  const web = pages[0]![0].webContents;
  const view = workspaceWindows.get(connection)!;
  web.getURL.mockReturnValue('http://127.0.0.1:4001/local/thread-1');
  expect(view.isLive('thread-1')).toBe(true);
  expect(view.isLive('thread-2')).toBe(false);
  sender.executeJavaScript.mockResolvedValueOnce([{ kind: 'goal', id: 'g' }]);
  expect(await view.snapshot('workspace_list_tabs')).toEqual([{ kind: 'goal', id: 'g' }]);
  web.getURL.mockReturnValue('http://127.0.0.1:4001/remote/thread-1');
  expect(view.isLive('thread-1')).toBe(false);
  controller.abort();
  expect(workspaceWindows.has(connection)).toBe(false);
});
