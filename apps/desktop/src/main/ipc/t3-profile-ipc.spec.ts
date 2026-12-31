import { runInNewContext } from 'node:vm';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workspaceWindows } from '../runtime/t3-workspace-tabs';
import { EventEmitter } from 'node:events';
import { ipcMain, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import {
  clipBounds,
  READINESS_STABLE_MS,
  RECLAIM_SAFETY_PROBE,
  registerT3ProfileIpc,
  t3ProfilePartition,
  workspaceReadinessScript,
  type T3ProfileIpcOptions,
} from './t3-profile-ipc';
import { DesktopPerformanceSettings } from '../lifecycle/desktop-performance-settings';

let viewConfigs: Array<{ partition?: string; additionalArguments?: string[] }> = [];
/** Partition storage root for sessions created by the default fixture. */
let sessionStoragePath: string | undefined;
let pageWebContentsHook: ((web: ReturnType<typeof createPageWebContents>) => void) | undefined;
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => false),
    getSelectedStorageBackend: () => 'gnome_libsecret',
    decryptStringAsync: vi.fn(async () => ({ result: '', shouldReEncrypt: false })),
  },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}) },
  WebContentsView: class {
    setVisible = vi.fn();
    setBounds = vi.fn();
    webContents: ReturnType<typeof createPageWebContents>;
    constructor(options?: { webPreferences?: { partition?: string } }) {
      viewConfigs.push(options?.webPreferences ?? {});
      this.webContents = createPageWebContents(currentSession);
      pageWebContentsHook?.(this.webContents);
    }
  },
}));
let pageId = 0;
let currentSession: ReturnType<typeof createSession> | undefined;
function createPageWebContents(session: ReturnType<typeof createSession>) {
  return Object.assign(new EventEmitter(), {
    id: ++pageId,
    mainFrame: { url: 'memoflow-t3://app/settings/providers' },
    setWindowOpenHandler: vi.fn(),
    getURL: vi.fn(() => 'memoflow-t3://app/settings/providers'),
    getOSProcessId: vi.fn(() => 4242),
    // Every page of one view shares its Profile partition's session.
    session,
    ipc: { handle: vi.fn() },
    isDestroyed: vi.fn(() => false),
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
  const protocolHandlers = new Map<string, unknown>();
  return {
    storagePath: sessionStoragePath,
    webRequest: {
      onCompleted: vi.fn((filter: unknown, listener?: (details: unknown) => void) => {
        listeners.length = 0;
        if (!listener) return;
        listeners.push({ filter, listener });
      }),
    },
    protocol: {
      handle: vi.fn((scheme: string, handler: unknown) => {
        protocolHandlers.set(scheme, handler);
      }),
      unhandle: vi.fn((scheme: string) => {
        protocolHandlers.delete(scheme);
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
    stableSchemeHandler: (scheme = 'memoflow-t3') => protocolHandlers.get(scheme),
  };
}
function performanceSettings() {
  const root = mkdtempSync(path.join(tmpdir(), 'mf-t3-performance-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return new DesktopPerformanceSettings(path.join(root, 'desktop-performance.json'));
}

function captureConsole() {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
      );
    }),
  );
  return {
    text: () => lines.join('\n'),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

function setProbe(web: { executeJavaScript: unknown }, result: unknown | (() => Promise<unknown>)) {
  const execute = vi.mocked(web.executeJavaScript as (code: string) => Promise<unknown>);
  execute.mockImplementation(async (code: string) =>
    code === RECLAIM_SAFETY_PROBE
      ? typeof result === 'function'
        ? await (result as () => Promise<unknown>)()
        : result
      : { ready: true, state: 'laid-out', samples: 8 },
  );
}

function fixture(
  ready = true,
  options: T3ProfileIpcOptions = {},
  session: ReturnType<typeof createSession> = createSession(),
) {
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
  currentSession = session;
  vi.mocked(ipcMain.handle).mockClear();
  vi.mocked(shell.openExternal).mockClear();
  viewConfigs = [];
  pageWebContentsHook = undefined;
  const t3Controller = registerT3ProfileIpc(
    profiles,
    () => (ready ? (owner as unknown as BrowserWindow) : null),
    options,
  );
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
    controller,
    ipcController: t3Controller,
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
      'memoflow-t3://app/settings/providers',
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
      'memoflow-t3://app/settings/providers',
    );
    expect(sender.send).not.toHaveBeenCalledWith('ai:t3:settings', expect.anything());
  });
  it('does not create a view if the session ends during the storage probe', async () => {
    const { send, controller, pages } = fixture();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await send();
    expect(pages).toHaveLength(0);
    expect(viewConfigs).toHaveLength(0);
  });

  it('only advertises native catalogs after a successful async storage probe', async () => {
    const first = fixture();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValueOnce(true);
    await first.send();
    await first.send({ surface: 'providers' });
    expect(viewConfigs[0]?.additionalArguments).toContain('--memoflow-t3-secure-catalog');
    expect(viewConfigs[1]?.additionalArguments).not.toContain('--memoflow-t3-secure-catalog');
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
  it('logs the failing stage and readiness state before tearing down a hidden page', async () => {
    // A page whose workspace never mounts: the readiness gate reports the page
    // state and the failed prepare() is logged before the hidden view closes.
    const { send, pages, owner } = fixture();
    pageWebContentsHook = (web) => {
      vi.mocked(web.executeJavaScript).mockImplementation(async (code: string) =>
        code === RECLAIM_SAFETY_PROBE
          ? { safe: true }
          : { ready: false, state: 'absent', samples: 7 },
      );
    };
    const output = captureConsole();
    let reply: unknown;
    try {
      reply = await send({ surface: 'providers' });
    } finally {
      output.restore();
    }
    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'T3_UNAVAILABLE', message: '无法加载 AI 页面' },
    });
    const first = pages[0]![0];
    expect(first.webContents.close).toHaveBeenCalled();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(first);
    const text = output.text();
    expect(text).toContain('T3 page prepare failed');
    expect(text).toContain('"stage":"readiness"');
    expect(text).toContain('"readinessState":"absent"');
    expect(text).toContain('"readinessSamples":7');
    expect(text).toMatch(/"elapsedMs":\d+/);
    // The view was never shown (the hidden gate holds), and the log carries no
    // credential-shaped fields.
    expect(first.setVisible).not.toHaveBeenLastCalledWith(true);
    expect(text).not.toMatch(/token|cookie|credential|authorization/i);
  });
  it('registers the stable-origin handler for the page partition before loading the URL', async () => {
    const { send, pages } = fixture();
    await send({ surface: 'providers' });
    const page = pages[0]![0];
    const web = page.webContents;
    const handleOrder = vi.mocked(web.session.protocol.handle).mock.invocationCallOrder[0]!;
    const loadOrder = vi.mocked(web.loadURL).mock.invocationCallOrder[0]!;
    // The scheme must be bound before the first document request is issued.
    expect(handleOrder).toBeLessThan(loadOrder);
    // And the per-page bridge handler is registered before the page loads too.
    const ipcOrder = vi.mocked(web.ipc.handle).mock.invocationCallOrder[0]!;
    expect(ipcOrder).toBeLessThan(loadOrder);
    // The page itself runs on the stable scheme in its own Profile partition.
    expect(viewConfigs[0]?.partition).toBe('persist:t3-profile-p_A');
    expect(web.loadURL).toHaveBeenCalledWith('memoflow-t3://app/settings/providers');
    // The preload receives the real backend addresses through additionalArguments,
    // never the scheme, so the bridge can reach the loopback server directly.
    expect(viewConfigs[0]?.additionalArguments).toEqual(
      expect.arrayContaining([
        '--memoflow-t3-origin=memoflow-t3://app',
        '--memoflow-t3-http-base=http://127.0.0.1:4001',
        '--memoflow-t3-ws-base=ws://127.0.0.1:4001',
      ]),
    );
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
    const output = captureConsole();
    try {
      const web = pages[0]![0].webContents;
      // A T3 document that dies or stops responding is a separate renderer from
      // the shell: without these events the only symptom is a surface that never
      // appears, which is what made #1929 indistinguishable from a slow load.
      web.emit('unresponsive');
      web.emit('responsive');
      web.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    } finally {
      output.restore();
    }
    const text = output.text();
    expect(text).toContain('Renderer process unresponsive');
    expect(text).toContain('Renderer process responsive again');
    expect(text).toContain('Renderer process exited unexpectedly');
    expect(text).toContain('"renderer":"t3-view"');
    expect(text).toContain('"surface":"providers"');
    expect(text).toContain('"reason":"crashed"');
    expect(text).toContain('"exitCode":133');
    expect(text).not.toContain('"renderer":"shell"');
  });

  it('drops a crashed T3 page and mounts a fresh native view on the next show', async () => {
    const { send, pages, owner } = fixture();
    await send({ surface: 'providers' });
    const first = pages[0]![0];
    expect(first.setVisible).toHaveBeenLastCalledWith(true);
    first.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    expect(first.webContents.close).toHaveBeenCalledOnce();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(first);
    // Duplicate or late crash notifications must not tear anything else down.
    first.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    expect(first.webContents.close).toHaveBeenCalledOnce();
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(pages).toHaveLength(2);
    const second = pages[1]![0];
    expect(second.webContents.loadURL).toHaveBeenCalledWith('memoflow-t3://app/settings/providers');
    expect(second.setVisible).toHaveBeenLastCalledWith(true);
  });

  it('rebuilds a page whose renderer was already destroyed instead of showing it', async () => {
    const { send, pages, owner } = fixture();
    await send({ surface: 'providers' });
    const first = pages[0]![0];
    first.webContents.isDestroyed.mockReturnValue(true);
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(pages).toHaveLength(2);
    expect(first.webContents.close).not.toHaveBeenCalled();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(first);
    expect(pages[1]![0].setVisible).toHaveBeenLastCalledWith(true);
  });

  it('does not show a view whose preparation finished after a hide', async () => {
    const { send, pages } = fixture();
    let releaseReadiness!: (value: { ready: boolean; state: string; samples: number }) => void;
    pageWebContentsHook = (web) => {
      pageWebContentsHook = undefined;
      web.executeJavaScript.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseReadiness = resolve;
          }),
      );
    };
    const showing = send({ surface: 'providers' });
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    expect(await send({ surface: 'providers', bounds: null })).toEqual({ ok: true, data: null });
    releaseReadiness({ ready: true, state: 'laid-out', samples: 8 });
    expect(await showing).toMatchObject({ ok: false });
    const page = pages[0]![0];
    expect(page.setVisible).not.toHaveBeenCalledWith(true);
    // A later show remounts the same hidden page instead of stranding it.
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(page.setVisible).toHaveBeenLastCalledWith(true);
    expect(pages).toHaveLength(1);
  });

  it('keeps the latest surface visible when a switched page finishes preparing late', async () => {
    const { send, pages } = fixture();
    let releaseProviders!: (value: { ready: boolean; state: string; samples: number }) => void;
    pageWebContentsHook = (web) => {
      pageWebContentsHook = undefined;
      web.executeJavaScript.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseProviders = resolve;
          }),
      );
    };
    const providers = send({ surface: 'providers' });
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    const chat = send({ surface: 'chat' });
    releaseProviders({ ready: true, state: 'laid-out', samples: 8 });
    expect(await providers).toMatchObject({ ok: false });
    expect(await chat).toMatchObject({ ok: true });
    expect(pages).toHaveLength(2);
    expect(pages[0]![0].setVisible).not.toHaveBeenCalledWith(true);
    expect(pages[1]![0].webContents.loadURL).toHaveBeenCalledWith('memoflow-t3://app/');
    expect(pages[1]![0].setVisible).toHaveBeenLastCalledWith(true);
  });

  it('reports a failure when the page crashes while its workspace is loading', async () => {
    const { send, pages } = fixture();
    let releaseReadiness!: (value: { ready: boolean; state: string; samples: number }) => void;
    pageWebContentsHook = (web) => {
      pageWebContentsHook = undefined;
      web.executeJavaScript.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseReadiness = resolve;
          }),
      );
    };
    const showing = send({ surface: 'providers' });
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    const first = pages[0]![0];
    first.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    releaseReadiness({ ready: true, state: 'laid-out', samples: 8 });
    expect(await showing).toMatchObject({
      ok: false,
      error: { code: 'T3_UNAVAILABLE', stage: 'view' },
    });
    expect(first.webContents.close).toHaveBeenCalledOnce();
    // Retrying after the failure builds a new page instead of reusing the crash.
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(pages).toHaveLength(2);
    expect(pages[1]![0].setVisible).toHaveBeenLastCalledWith(true);
  });

  it('treats repeated show and hide requests as idempotent for one page', async () => {
    const { send, pages } = fixture();
    await send({ surface: 'providers' });
    const page = pages[0]![0];
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(pages).toHaveLength(1);
    expect(page.webContents.loadURL).toHaveBeenCalledOnce();
    expect(page.setVisible).toHaveBeenLastCalledWith(true);
    expect((await send({ surface: 'providers', bounds: null })).ok).toBe(true);
    const hiddenCalls = page.setVisible.mock.calls.length;
    expect((await send({ surface: 'providers', bounds: null })).ok).toBe(true);
    expect(page.setVisible).toHaveBeenCalledTimes(hiddenCalls);
    expect(page.setVisible).toHaveBeenLastCalledWith(false);
    expect((await send({ surface: 'providers' })).ok).toBe(true);
    expect(pages).toHaveLength(1);
    expect(page.webContents.loadURL).toHaveBeenCalledOnce();
    expect(page.setVisible).toHaveBeenLastCalledWith(true);
  });

  it('remounts providers after idle reclaim without letting the old timer close the new page', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      const { send, pages } = fixture(true, { performance });
      await send({ surface: 'providers' });
      const first = pages[0]![0];
      setProbe(first.webContents, { safe: true });
      await send({ surface: 'providers', bounds: null });
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(first.webContents.close).toHaveBeenCalledOnce();
      expect((await send({ surface: 'providers' })).ok).toBe(true);
      expect(pages).toHaveLength(2);
      const second = pages[1]![0];
      expect(second.webContents.loadURL).toHaveBeenCalledWith(
        'memoflow-t3://app/settings/providers',
      );
      expect(second.setVisible).toHaveBeenLastCalledWith(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(second.webContents.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reclaims idle providers/tools before chat without stopping the T3 service', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      const { send, pages, connection, ipcController } = fixture(true, { performance });
      await send({ surface: 'providers' });
      await send({ surface: 'tools' });
      await send({ surface: 'chat' });
      expect(ipcController.hasActiveViews()).toBe(true);
      const providers = pages[0]![0];
      const tools = pages[1]![0];
      const chat = pages[2]![0];
      for (const page of [providers, tools, chat]) setProbe(page.webContents, { safe: true });
      await send({ bounds: null });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(providers.webContents.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(providers.webContents.close).toHaveBeenCalledOnce();
      expect(tools.webContents.close).toHaveBeenCalledOnce();
      expect(chat.webContents.close).not.toHaveBeenCalled();
      expect(connection.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).toHaveBeenCalledOnce();
      expect(connection.close).not.toHaveBeenCalled();
      expect(ipcController.hasActiveViews()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats menu occlusion as transient and reclaims only after a real departure', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      const { send, pages } = fixture(true, { performance });
      await send();
      const chat = pages[0]![0];
      setProbe(chat.webContents, { safe: true });
      expect(await send({ bounds: null, transient: true })).toEqual({ ok: true, data: null });
      expect(chat.setVisible).toHaveBeenLastCalledWith(false);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(chat.webContents.close).not.toHaveBeenCalled();
      await send({ bounds: null });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels idle timers on reactivation and ignores stale probes from the old timer', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      const { send, pages } = fixture(true, { performance });
      await send();
      const chat = pages[0]![0];
      setProbe(chat.webContents, { safe: true });
      await send({ bounds: null });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await send();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(chat.webContents.close).not.toHaveBeenCalled();

      let release!: (value: { safe: boolean }) => void;
      const pending = new Promise<{ safe: boolean }>((resolve) => {
        release = resolve;
      });
      setProbe(chat.webContents, () => pending);
      await send({ bounds: null });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await send();
      await send({ bounds: null });
      release({ safe: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps pages with drafts or pending state and skips reclamation while loading', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      const { send, pages, ipcController } = fixture(true, { performance });
      await send();
      const chat = pages[0]![0];
      setProbe(chat.webContents, { safe: false });
      expect(await ipcController.canHibernate()).toBe(false);
      await send({ bounds: null });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).not.toHaveBeenCalled();

      setProbe(chat.webContents, () => Promise.reject(new Error('probe failed')));
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).not.toHaveBeenCalled();

      (chat.webContents as unknown as { isLoading: () => boolean }).isLoading = () => true;
      setProbe(chat.webContents, { safe: true });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      expect(chat.webContents.close).not.toHaveBeenCalled();
      (chat.webContents as unknown as { isLoading: () => boolean }).isLoading = () => false;
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(chat.webContents.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reschedules or cancels timers on policy changes and honors memory pressure', async () => {
    vi.useFakeTimers();
    try {
      const performance = performanceSettings();
      let pressure = false;
      const { send, pages } = fixture(true, {
        performance,
        isUnderMemoryPressure: () => pressure,
      });
      await send({ surface: 'providers' });
      const providers = pages[0]![0];
      setProbe(providers.webContents, { safe: true });
      await send({ surface: 'providers', bounds: null });

      pressure = true;
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(providers.webContents.close).toHaveBeenCalledOnce();

      await send({ surface: 'tools' });
      const tools = pages[1]![0];
      setProbe(tools.webContents, { safe: true });
      await send({ surface: 'tools', bounds: null });
      performance.update({ memoryPolicy: 'performance' });
      pressure = false;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(tools.webContents.close).not.toHaveBeenCalled();
      performance.update({ memoryPolicy: 'memory-saver' });
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(tools.webContents.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows main-window sleep only when every loaded T3 page is safe', async () => {
    const { send, pages, ipcController } = fixture();
    expect(await ipcController.canHibernate()).toBe(true);
    await send();
    const chat = pages[0]![0];
    setProbe(chat.webContents, { safe: false });
    expect(await ipcController.canHibernate()).toBe(false);
    setProbe(chat.webContents, { safe: true });
    expect(await ipcController.canHibernate()).toBe(true);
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
  web.getURL.mockReturnValue('memoflow-t3://app/local/thread-1');
  expect(view.isLive('thread-1')).toBe(true);
  expect(view.isLive('thread-2')).toBe(false);
  sender.executeJavaScript.mockResolvedValueOnce([{ kind: 'goal', id: 'g' }]);
  expect(await view.snapshot('workspace_list_tabs')).toEqual([{ kind: 'goal', id: 'g' }]);
  web.getURL.mockReturnValue('memoflow-t3://app/remote/thread-1');
  expect(view.isLive('thread-1')).toBe(false);
  controller.abort();
  expect(workspaceWindows.has(connection)).toBe(false);
});

describe('T3 stable frontend origin (#1984)', () => {
  it('keeps the page origin stable across backend port changes and isolates partitions', async () => {
    const first = fixture();
    await first.send({ surface: 'providers' });
    await first.send();
    const firstUrls = first.pages.map(([view]: [any]) => view.webContents.loadURL.mock.calls[0][0]);
    expect(firstUrls).toEqual(['memoflow-t3://app/settings/providers', 'memoflow-t3://app/']);
    // The scheme handler proxies to the current backend port, not the URL the
    // page loaded from.
    const handler = first.session.stableSchemeHandler() as (request: Request) => Promise<Response>;
    expect(typeof handler).toBe('function');
    expect(handler).toBeDefined();
    // A restarted backend on a different port keeps the page origin; only the
    // bootstrap URL the preload hands to the client changes.
    const restarted = fixture();
    restarted.connection.httpBaseUrl = 'http://127.0.0.1:4002';
    await restarted.send({ surface: 'providers' });
    expect(restarted.pages[0][0].webContents.loadURL).toHaveBeenCalledWith(
      'memoflow-t3://app/settings/providers',
    );
    expect(viewConfigs.at(-1)?.additionalArguments).toEqual(
      expect.arrayContaining([
        '--memoflow-t3-origin=memoflow-t3://app',
        '--memoflow-t3-http-base=http://127.0.0.1:4002',
        '--memoflow-t3-ws-base=ws://127.0.0.1:4002',
      ]),
    );
    // Every Profile still gets its own persistent partition for the stable origin,
    // and the origin marker is per partition (never shared across profiles).
    expect(viewConfigs[0]?.partition).toBe('persist:t3-profile-p_A');
    expect(viewConfigs[viewConfigs.length - 1]?.partition).toBe('persist:t3-profile-p_A');
  });

  it('records the stable origin per partition and shows a one-time re-pairing notice on upgrade', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mf-t3-origin-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const partition = path.join(root, 'partitions', 't3-profile-p_A');
    const otherPartition = path.join(root, 'partitions', 't3-profile-p_B');
    mkdirSync(path.join(partition, 'IndexedDB'), { recursive: true });
    writeFileSync(path.join(partition, 'IndexedDB', 'leveldb'), 'legacy');
    mkdirSync(otherPartition, { recursive: true });
    writeFileSync(path.join(partition, 't3-catalog.enc'), Buffer.from('catalog'));
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValue({
      result: '{}',
      shouldReEncrypt: false,
    } as never);
    try {
      sessionStoragePath = partition;
      const upgraded = fixture();
      const reply = await upgraded.send({ surface: 'providers' });
      expect(reply).toMatchObject({ ok: true, notice: { code: 'T3_ORIGIN_REPAIRED' } });
      // The catalog survives untouched, only the origin marker is written.
      expect(readFileSync(path.join(partition, 't3-catalog.enc'), 'utf8')).toBe('catalog');
      // The notice is one-time: a second show in the same view or a later view
      // on the same partition no longer repeats it.
      expect(await upgraded.send({ surface: 'providers', bounds: null })).toEqual({
        ok: true,
        data: null,
      });
      expect(await upgraded.send({ surface: 'providers' })).toEqual({ ok: true, data: null });
      await vi.waitFor(() =>
        expect(
          JSON.parse(readFileSync(path.join(partition, 't3-frontend-origin.json'), 'utf8')),
        ).toEqual({ origin: 'memoflow-t3://app' }),
      );
      sessionStoragePath = partition;
      const restarted = fixture();
      expect(await restarted.send({ surface: 'providers' })).toEqual({ ok: true, data: null });
      // The other Profile's partition is untouched and stays unmarked.
      expect(existsSync(path.join(otherPartition, 't3-frontend-origin.json'))).toBe(false);
    } finally {
      sessionStoragePath = undefined;
      vi.mocked(safeStorage.decryptStringAsync).mockReset();
    }
  });
});
