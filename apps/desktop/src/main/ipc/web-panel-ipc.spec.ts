import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebPanelChannels } from '@memoflow/desktop-contracts';

import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

const sessions: MockSessionLike[] = [];
const views: MockViewLike[] = [];

vi.mock('electron', async () => {
  const { EventEmitter: MockEventEmitter } = await import('node:events');
  class MockWebContents extends MockEventEmitter {
    id: number;
    session: MockSession;
    url = '';
    title = '';
    destroyed = false;
    windowOpenHandler: ((details: { url: string }) => unknown) | undefined;
    setWindowOpenHandler = vi.fn((handler: (details: { url: string }) => unknown) => {
      this.windowOpenHandler = handler;
    });
    loadURL = vi.fn(async (url: string) => {
      this.url = url;
    });
    getURL = vi.fn(() => this.url);
    getTitle = vi.fn(() => this.title);
    canGoBack = vi.fn(() => false);
    canGoForward = vi.fn(() => false);
    isDestroyed = vi.fn(() => this.destroyed);
    close = vi.fn(() => {
      this.destroyed = true;
      this.emit('destroyed');
    });
    executeJavaScript = vi.fn(async () => ({ selection: '  quoted\nline  ' }));
    stop = vi.fn();
    reload = vi.fn();
    goBack = vi.fn();
    goForward = vi.fn();

    constructor(session: MockSession) {
      super();
      this.id = 100 + views.length;
      this.session = session;
    }
  }

  class MockSession extends MockEventEmitter {
    webRequest = {
      onBeforeRequest: vi.fn((filter: unknown, listener?: (...args: unknown[]) => void) => {
        this.beforeRequest = filter === null ? null : listener;
      }),
      onCompleted: vi.fn((filter: unknown, listener?: (...args: unknown[]) => void) => {
        this.completed = filter === null ? null : listener;
      }),
    };
    beforeRequest: ((...args: unknown[]) => void) | null | undefined;
    completed: ((...args: unknown[]) => void) | null | undefined;
    permissionRequest: ((...args: unknown[]) => void) | null | undefined;
    permissionCheck: (() => boolean) | null | undefined;
    setPermissionRequestHandler = vi.fn((handler: ((...args: unknown[]) => void) | null) => {
      this.permissionRequest = handler;
    });
    setPermissionCheckHandler = vi.fn((handler: (() => boolean) | null) => {
      this.permissionCheck = handler;
    });
    clearStorageData = vi.fn(async () => {});
    clearCache = vi.fn(async () => {});
    clearAuthCache = vi.fn(async () => {});
  }

  class MockWebContentsView {
    options: unknown;
    webContents: MockWebContents;
    setVisible = vi.fn();
    setBounds = vi.fn();

    constructor(options?: { webPreferences?: Record<string, unknown> }) {
      this.options = options;
      const session = new MockSession();
      sessions.push(session as unknown as MockSessionLike);
      this.webContents = new MockWebContents(session);
      views.push(this as unknown as MockViewLike);
    }
  }

  return {
    ipcMain: { handle: vi.fn() },
    shell: { openExternal: vi.fn(async () => {}) },
    WebContentsView: MockWebContentsView,
  };
});

import { registerWebPanelIpc } from './web-panel-ipc';

interface MockSessionLike extends EventEmitter {
  beforeRequest: ((...args: unknown[]) => void) | null | undefined;
  completed: ((...args: unknown[]) => void) | null | undefined;
  permissionRequest: ((...args: unknown[]) => void) | null | undefined;
  permissionCheck: (() => boolean) | null | undefined;
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
  clearStorageData: ReturnType<typeof vi.fn>;
  clearCache: ReturnType<typeof vi.fn>;
  clearAuthCache: ReturnType<typeof vi.fn>;
}

interface MockWebContentsLike extends EventEmitter {
  id: number;
  session: MockSessionLike;
  url: string;
  title: string;
  destroyed: boolean;
  windowOpenHandler: ((details: { url: string }) => { action: string }) | undefined;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  getURL: ReturnType<typeof vi.fn>;
  getTitle: ReturnType<typeof vi.fn>;
  canGoBack: ReturnType<typeof vi.fn>;
  canGoForward: ReturnType<typeof vi.fn>;
  isDestroyed: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  executeJavaScript: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  goBack: ReturnType<typeof vi.fn>;
  goForward: ReturnType<typeof vi.fn>;
}

interface MockViewLike {
  options: { webPreferences: Record<string, unknown> };
  webContents: MockWebContentsLike;
  setVisible: ReturnType<typeof vi.fn>;
  setBounds: ReturnType<typeof vi.fn>;
}

interface MockOwner extends EventEmitter {
  webContents: MockWebContentsLike & {
    mainFrame: object;
    send: ReturnType<typeof vi.fn>;
    getZoomFactor: ReturnType<typeof vi.fn>;
  };
  contentView: {
    addChildView: ReturnType<typeof vi.fn>;
    removeChildView: ReturnType<typeof vi.fn>;
  };
  isDestroyed: ReturnType<typeof vi.fn>;
  getContentBounds: ReturnType<typeof vi.fn>;
}

function createOwner(): MockOwner {
  const mainFrame = {};
  const sender = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame,
    send: vi.fn(),
    getZoomFactor: vi.fn(() => 1),
    isDestroyed: vi.fn(() => false),
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: vi.fn(() => false),
    getContentBounds: vi.fn(() => ({ width: 900, height: 700 })),
  });
  return owner as unknown as MockOwner;
}

function eventFor(owner: MockOwner, overrides: Record<string, unknown> = {}): IpcMainInvokeEvent {
  return {
    sender: owner.webContents,
    senderFrame: owner.webContents.mainFrame,
    ...overrides,
  } as unknown as IpcMainInvokeEvent;
}

function setup(options: { loadTimeoutMs?: number } = {}) {
  const owner = createOwner();
  const profiles = {
    active: 'p_A' as string | null,
    generation: 1,
    getActiveProfileId() {
      return this.active;
    },
    getProfileGeneration() {
      return this.generation;
    },
  };
  const ipcHandle = vi.mocked(ipcMain.handle);
  ipcHandle.mockClear();
  vi.mocked(shell.openExternal).mockClear();
  views.length = 0;
  sessions.length = 0;
  const resolveHost = vi.fn(async (host: string) => {
    if (host === 'private.example' || host === 'rebind.example') return ['10.0.0.8'];
    if (host === 'broken.example') throw new Error('ENOTFOUND');
    return ['93.184.216.34'];
  });
  const controller = registerWebPanelIpc(profiles, () => owner as unknown as BrowserWindow, {
    resolveHost,
    cacheTtlMs: 0,
    loadTimeoutMs: options.loadTimeoutMs,
    openExternal: vi.mocked(shell.openExternal),
  });
  const handlers = new Map(
    ipcHandle.mock.calls.map(([channel, handler]) => [
      channel as string,
      handler as (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>,
    ]),
  );
  const invoke = async (channel: string, payload: unknown, ownerOverride = owner) =>
    (handlers.get(channel) as (event: IpcMainInvokeEvent, payload: unknown) => Promise<any>)(
      eventFor(ownerOverride),
      payload,
    );
  const open = (url: string, bounds = { x: 450, y: 40, width: 420, height: 600 }) =>
    invoke(WebPanelChannels.OPEN, { profileId: 'p_A', url, bounds });
  return { owner, profiles, controller, handlers, invoke, open, resolveHost };
}

function lastState(owner: MockOwner) {
  const calls = owner.webContents.send.mock.calls.filter(
    ([channel]) => channel === WebPanelChannels.STATE,
  );
  return calls.at(-1)?.[1] as Record<string, unknown> | undefined;
}

describe('registerWebPanelIpc', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers the isolated panel channels', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(
      [
        WebPanelChannels.OPEN,
        WebPanelChannels.LAYOUT,
        WebPanelChannels.NAVIGATE,
        WebPanelChannels.CLOSE,
        WebPanelChannels.QUOTE,
        WebPanelChannels.OPEN_EXTERNAL,
      ].sort(),
    );
  });

  it('rejects calls from untrusted frames, windows and inactive profiles', async () => {
    const { owner, open, profiles } = setup();
    const other = createOwner();
    const wrongSender = await invokeOpen(
      WebPanelChannels.OPEN,
      {
        profileId: 'p_A',
        url: 'https://docs.example/',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
      },
      eventFor(owner, { sender: other.webContents }),
    );
    expect(wrongSender).toMatchObject({ ok: false, error: { code: 'PROFILE_CHANGED' } });
    const wrongFrame = await invokeOpen(
      WebPanelChannels.OPEN,
      {
        profileId: 'p_A',
        url: 'https://docs.example/',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
      },
      eventFor(owner, { senderFrame: other.webContents.mainFrame }),
    );
    expect(wrongFrame).toMatchObject({ ok: false, error: { code: 'PROFILE_CHANGED' } });
    expect(
      await open('https://docs.example/', { x: 0, y: 0, width: 10, height: 10 }),
    ).toMatchObject({
      ok: true,
    });
    profiles.active = 'p_B';
    const denied = await open('https://docs.example/');
    expect(denied).toMatchObject({ ok: false, error: { code: 'PROFILE_CHANGED' } });
    expect(views).toHaveLength(1);
  });

  it('blocks disallowed schemes, missing targets and private DNS resolution', async () => {
    const { open, resolveHost } = setup();
    expect(await open('http://docs.example/')).toMatchObject({
      ok: false,
      error: { code: 'WEB_PANEL_BLOCKED', context: { reason: 'blocked-protocol' } },
    });
    expect(await open('https://127.0.0.1/')).toMatchObject({
      ok: false,
      error: { context: { reason: 'blocked-local' } },
    });
    expect(await open('https://private.example/')).toMatchObject({
      ok: false,
      error: { context: { reason: 'blocked-private' } },
    });
    expect(await open('https://broken.example/')).toMatchObject({
      ok: false,
      error: { context: { reason: 'blocked-dns' } },
    });
    expect(await open('file:///etc/passwd')).toMatchObject({
      ok: false,
      error: { context: { reason: 'blocked-protocol' } },
    });
    expect(await open('https://docs.example/')).toMatchObject({ ok: true });
    expect(resolveHost).toHaveBeenCalledWith('docs.example');
    expect(views).toHaveLength(1);
  });

  it('creates a sandboxed non-persistent isolated view with no preload or Node access', async () => {
    const { owner, open } = setup();
    const result = await open('https://docs.example/guide');
    expect(result).toMatchObject({
      ok: true,
      data: { status: 'loading', loading: true, url: 'https://docs.example/guide' },
    });
    const view = views[0] as unknown as MockViewLike;
    expect(views).toHaveLength(1);
    const prefs = view.options.webPreferences;
    expect(prefs.partition).toMatch(/^web-panel-p_A-\d+$/);
    expect(String(prefs.partition)).not.toMatch(/^persist:/);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.webviewTag).toBe(false);
    expect(prefs).not.toHaveProperty('preload');
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.setVisible).toHaveBeenCalledWith(true);
    expect(view.setBounds).toHaveBeenCalledWith({ x: 450, y: 40, width: 420, height: 600 });
    expect(view.webContents.loadURL).toHaveBeenCalledWith('https://docs.example/guide');
    expect(lastState(owner)).toMatchObject({ profileId: 'p_A', status: 'loading' });
  });

  it('denies permissions, popups, downloads and private subresources', async () => {
    const { owner, open } = setup();
    await open('https://docs.example/');
    const view = views[0] as unknown as MockViewLike;
    const web = view.webContents;
    const session = web.session;

    expect(session.permissionCheck?.()).toBe(false);
    const callback = vi.fn();
    session.permissionRequest?.(web, 'media', callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(lastState(owner)).toMatchObject({
      notice: { code: 'permission-denied' },
    });

    expect(web.windowOpenHandler?.({ url: 'https://login.example/sso' })).toEqual({
      action: 'deny',
    });
    expect(lastState(owner)).toMatchObject({
      notice: { code: 'popup-blocked', url: 'https://login.example/sso' },
    });
    expect(web.windowOpenHandler?.({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' });
    expect(lastState(owner)).toMatchObject({
      notice: { code: 'popup-blocked', url: null },
    });

    const preventDownload = vi.fn();
    session.emit('will-download', { preventDefault: preventDownload });
    expect(preventDownload).toHaveBeenCalledTimes(1);
    expect(lastState(owner)).toMatchObject({ notice: { code: 'download-blocked' } });

    const publicCallback = vi.fn();
    session.beforeRequest?.({ url: 'https://cdn.example/app.js' }, publicCallback);
    await vi.waitFor(() => expect(publicCallback).toHaveBeenCalledWith({ cancel: false }));
    const privateCallback = vi.fn();
    session.beforeRequest?.({ url: 'https://rebind.example/app.js' }, privateCallback);
    await vi.waitFor(() => expect(privateCallback).toHaveBeenCalledWith({ cancel: true }));
    expect(lastState(owner)).toMatchObject({ notice: { code: 'navigation-blocked' } });

    const customCallback = vi.fn();
    session.beforeRequest?.({ url: 'file:///tmp/secret' }, customCallback);
    await vi.waitFor(() => expect(customCallback).toHaveBeenCalledWith({ cancel: true }));
  });

  it('blocks disallowed main-frame and redirect navigations', async () => {
    const { open } = setup();
    await open('https://docs.example/');
    const web = (views[0] as unknown as MockViewLike).webContents;
    const navEvent = { preventDefault: vi.fn() };
    web.emit('will-navigate', navEvent, 'http://127.0.0.1:4001/');
    expect(navEvent.preventDefault).toHaveBeenCalledTimes(1);
    const redirectEvent = { preventDefault: vi.fn() };
    web.emit('will-redirect', redirectEvent, 'https://service.internal/');
    expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1);
    const cleanEvent = { preventDefault: vi.fn() };
    web.emit('will-navigate', cleanEvent, 'https://docs.example/next');
    expect(cleanEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('keeps only one active page and releases view, listeners and session data on close', async () => {
    const { owner, open, invoke } = setup();
    await open('https://one.example/');
    const first = views[0] as unknown as MockViewLike;
    await open('https://two.example/');
    const second = views[1] as unknown as MockViewLike;
    expect(views).toHaveLength(2);
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(first);
    expect(first.webContents.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(first.webContents.session.clearStorageData).toHaveBeenCalled());
    expect(first.webContents.session.clearCache).toHaveBeenCalled();
    expect(first.webContents.session.clearAuthCache).toHaveBeenCalled();

    expect(await invoke(WebPanelChannels.CLOSE, { profileId: 'p_A' })).toMatchObject({ ok: true });
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(second);
    expect(second.webContents.close).toHaveBeenCalledTimes(1);
    expect(second.webContents.session.beforeRequest).toBeNull();
    await vi.waitFor(() => expect(second.webContents.session.clearStorageData).toHaveBeenCalled());
    expect(lastState(owner)).toMatchObject({ status: 'closed', url: null, title: '' });
    expect(await invoke(WebPanelChannels.QUOTE, { profileId: 'p_A' })).toMatchObject({
      ok: false,
      error: { code: 'WEB_PANEL_CLOSED' },
    });
  });

  it('reports offline, certificate, HTTP and crash errors and keeps editing available', async () => {
    const { owner, open } = setup();
    await open('https://docs.example/');
    const first = (views[0] as unknown as MockViewLike).webContents;
    first.emit(
      'did-fail-load',
      {},
      -106,
      'ERR_INTERNET_DISCONNECTED',
      'https://docs.example/',
      true,
    );
    expect(lastState(owner)).toMatchObject({ status: 'error', error: 'offline', loading: false });

    const secondOpen = await open('https://docs.example/2');
    expect(secondOpen).toMatchObject({ ok: true });
    const second = (views[1] as unknown as MockViewLike).webContents;
    second.emit(
      'did-fail-load',
      {},
      -200,
      'ERR_CERT_AUTHORITY_INVALID',
      'https://docs.example/2',
      true,
    );
    expect(lastState(owner)).toMatchObject({ status: 'error', error: 'certificate' });

    await open('https://docs.example/3');
    const thirdView = views[2] as unknown as MockViewLike;
    thirdView.webContents.session.completed?.({
      resourceType: 'mainFrame',
      statusCode: 403,
    });
    expect(lastState(owner)).toMatchObject({ status: 'error', error: 'embed-denied' });

    await open('https://docs.example/4');
    const fourthView = views[3] as unknown as MockViewLike;
    fourthView.webContents.emit('render-process-gone');
    expect(lastState(owner)).toMatchObject({ status: 'error', error: 'crashed' });
    expect(fourthView.webContents.close).toHaveBeenCalled();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(fourthView);
  });

  it('times out a stalled load and hides the view', async () => {
    vi.useFakeTimers();
    try {
      const { owner, open } = setup({ loadTimeoutMs: 50 });
      await open('https://slow.example/');
      const view = views[0] as unknown as MockViewLike;
      await vi.advanceTimersByTimeAsync(60);
      expect(view.webContents.stop).toHaveBeenCalledTimes(1);
      expect(lastState(owner)).toMatchObject({ status: 'error', error: 'timeout' });
      expect(view.setVisible).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sanitizes quoted selection and validates the reported target', async () => {
    const { open, invoke } = setup();
    await open('https://docs.example/');
    const web = (views[0] as unknown as MockViewLike).webContents;
    web.url = 'https://docs.example/read';
    web.executeJavaScript.mockResolvedValueOnce({
      selection: '\u0000  line 1\r\nline 2\u0007  ',
    });
    const quote = await invoke(WebPanelChannels.QUOTE, { profileId: 'p_A' });
    expect(quote).toMatchObject({
      ok: true,
      data: {
        url: 'https://docs.example/read',
        selection: 'line 1\nline 2',
      },
    });
  });

  it('opens the displayed https/http target in the system browser and rejects invalid schemes', async () => {
    const { open, invoke } = setup();
    await open('https://docs.example/a');
    expect(await invoke(WebPanelChannels.OPEN_EXTERNAL, { profileId: 'p_A' })).toMatchObject({
      ok: true,
      data: { opened: true },
    });
    expect(vi.mocked(shell.openExternal)).toHaveBeenCalledWith('https://docs.example/a');
    expect(
      await invoke(WebPanelChannels.OPEN_EXTERNAL, {
        profileId: 'p_A',
        url: 'http://example.com/legacy',
      }),
    ).toMatchObject({ ok: true });
    expect(vi.mocked(shell.openExternal)).toHaveBeenLastCalledWith('http://example.com/legacy');
    expect(
      await invoke(WebPanelChannels.OPEN_EXTERNAL, {
        profileId: 'p_A',
        url: 'file:///etc/passwd',
      }),
    ).toMatchObject({ ok: false, error: { context: { reason: 'blocked-protocol' } } });
  });

  it('releases the page on profile lock/switch dispose and on window destruction', async () => {
    const { owner, open, controller } = setup();
    await open('https://docs.example/');
    const first = views[0] as unknown as MockViewLike;
    controller.dispose();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(first);
    expect(first.webContents.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(first.webContents.session.clearStorageData).toHaveBeenCalled());

    await open('https://docs.example/2');
    const second = views[1] as unknown as MockViewLike;
    owner.emit('closed');
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(second);
    expect(second.webContents.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(second.webContents.session.clearStorageData).toHaveBeenCalled());
  });
});

async function invokeOpen(
  channel: string,
  payload: unknown,
  event: IpcMainInvokeEvent,
): Promise<unknown> {
  const entry = vi.mocked(ipcMain.handle).mock.calls.find(([registered]) => registered === channel);
  expect(entry).toBeTruthy();
  return (entry![1] as (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>)(
    event,
    payload,
  );
}
