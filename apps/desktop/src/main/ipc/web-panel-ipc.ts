import {
  ipcMain,
  shell,
  WebContentsView,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type Rectangle,
  type Session,
  type WebContents,
} from 'electron';
import {
  WebPanelChannels,
  WebPanelLayoutRequestSchema,
  WebPanelNavigateRequestSchema,
  WebPanelOpenExternalRequestSchema,
  WebPanelOpenRequestSchema,
  WebPanelProfileRequestSchema,
  type WebPanelErrorCode,
  type WebPanelNoticeCode,
  type WebPanelState,
} from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { registerMemoryWebContents } from '../utils/memory-process-registry';
import {
  checkWebPanelNavigation,
  createWebPanelPolicy,
  type WebPanelPolicyOptions,
} from '../web-panel/web-panel-policy';

export interface WebPanelIpcProfiles {
  getActiveProfileId(): string | null;
  getProfileGeneration(): number;
}

export interface WebPanelIpcOptions extends WebPanelPolicyOptions {
  /** Abort a main-frame load that produces no terminal event. */
  loadTimeoutMs?: number;
  openExternal?: (url: string) => Promise<unknown>;
}

export interface WebPanelIpcController {
  /** Release the isolated page, session listeners and cached state. */
  dispose(): void;
}

const DEFAULT_LOAD_TIMEOUT_MS = 20_000;
const QUOTE_MAX_CHARS = 10_000;
const TITLE_MAX_CHARS = 300;
const SELECTION_PROBE = `(() => {
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  return {
    selection: selection ? selection.toString() : '',
  };
})()`;

interface ActivePanel {
  owner: BrowserWindow;
  profileId: string;
  generation: number;
  view: WebContentsView;
  web: WebContents;
  session: Session;
  state: WebPanelState;
  bounds: Rectangle | null;
  visible: boolean;
  revision: number;
  cleanup: Array<() => void>;
  releaseMemory: () => void;
  loadTimer: ReturnType<typeof setTimeout> | undefined;
  tornDown: boolean;
  teardown: Promise<void>;
}

function emptyState(profileId: string): WebPanelState {
  return {
    profileId,
    url: null,
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    status: 'closed',
    error: null,
    notice: null,
  };
}

function blocked(reason: WebPanelErrorCode) {
  return fail({
    code: 'WEB_PANEL_BLOCKED',
    message: '该地址不能在侧边面板中安全打开，请转到系统浏览器',
    context: { reason },
  });
}

function externalTarget(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
      return null;
    return url;
  } catch {
    return null;
  }
}

function sanitizeTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX_CHARS);
}

function sanitizeSelection(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, QUOTE_MAX_CHARS);
}

function clampBounds(
  bounds: { x: number; y: number; width: number; height: number },
  owner: BrowserWindow,
): Rectangle | null {
  const zoom =
    typeof owner.webContents?.getZoomFactor === 'function' ? owner.webContents.getZoomFactor() : 1;
  const size = typeof owner.getContentBounds === 'function' ? owner.getContentBounds() : undefined;
  if (!size || size.width <= 0 || size.height <= 0) return bounds;
  const x = Math.max(0, Math.ceil(bounds.x * zoom));
  const y = Math.max(0, Math.ceil(bounds.y * zoom));
  const width = Math.min(size.width, Math.floor((bounds.x + bounds.width) * zoom)) - x;
  const height = Math.min(size.height, Math.floor((bounds.y + bounds.height) * zoom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function loadErrorCode(errorCode: number): WebPanelErrorCode {
  if (errorCode === -7) return 'timeout';
  if (errorCode === -105 || errorCode === -106 || errorCode === -109 || errorCode === -118)
    return 'offline';
  if (errorCode <= -200 && errorCode > -300) return 'certificate';
  if (errorCode === -501) return 'embed-denied';
  return 'embed-denied';
}

/**
 * Registers the single-page isolated web panel (#1945).
 *
 * Every channel is limited to the trusted main-window main frame and the
 * active unlocked Profile generation. The page uses a fresh in-memory
 * partition per open (never `persist:`), has no preload or Node access, and all
 * navigation/subrequest policy checks happen in this main process.
 */
export function registerWebPanelIpc(
  profiles: WebPanelIpcProfiles,
  mainWindow: () => BrowserWindow | null,
  options: WebPanelIpcOptions = {},
): WebPanelIpcController {
  const policy = createWebPanelPolicy(options);
  const loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
  const openExternal = options.openExternal ?? ((url: string) => shell.openExternal(url));
  let active: ActivePanel | undefined;
  let retryTarget: {
    owner: BrowserWindow;
    profileId: string;
    generation: number;
    url: string;
    bounds: Rectangle | null;
  } | null = null;
  let lastTargetUrl: string | null = null;
  let revision = 0;
  let partitionSeq = 0;

  const requireOwner = (event: IpcMainInvokeEvent): BrowserWindow | null => {
    const owner = mainWindow();
    if (!owner || owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return null;
    if (event.sender !== owner.webContents) return null;
    const frame = event.senderFrame;
    if (!frame || frame !== owner.webContents.mainFrame) return null;
    return owner;
  };

  const profileGeneration = (owner: BrowserWindow, profileId: string): number | null => {
    if (mainWindow() !== owner || owner.isDestroyed()) return null;
    if (profiles.getActiveProfileId() !== profileId) return null;
    return profiles.getProfileGeneration();
  };

  const stillValid = (owner: BrowserWindow, profileId: string, generation: number): boolean =>
    mainWindow() === owner &&
    !owner.isDestroyed() &&
    !owner.webContents?.isDestroyed?.() &&
    profiles.getActiveProfileId() === profileId &&
    profiles.getProfileGeneration() === generation;

  const sendState = (owner: BrowserWindow, state: WebPanelState): void => {
    if (owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return;
    owner.webContents.send(WebPanelChannels.STATE, state);
  };

  const emitState = (panel: ActivePanel, notice: WebPanelState['notice'] = null): void => {
    const snapshot: WebPanelState = { ...panel.state, notice };
    panel.state.notice = null;
    sendState(panel.owner, snapshot);
  };

  const pushNotice = (
    panel: ActivePanel,
    code: WebPanelNoticeCode,
    url: string | null = null,
  ): void => {
    if (panel.tornDown) return;
    emitState(panel, { code, url });
  };

  const clearLoadTimer = (panel: ActivePanel): void => {
    if (panel.loadTimer) clearTimeout(panel.loadTimer);
    panel.loadTimer = undefined;
  };

  const clearSession = async (session: Session): Promise<void> => {
    try {
      // Electron only keeps the last listener per event; this session belongs to
      // the torn-down page, so detach it before releasing data.
      session.webRequest?.onBeforeRequest?.(null);
      session.webRequest?.onCompleted?.(null);
      if (typeof session.setPermissionRequestHandler === 'function')
        session.setPermissionRequestHandler(null);
      if (typeof session.setPermissionCheckHandler === 'function')
        session.setPermissionCheckHandler(null);
      await Promise.allSettled([
        session.clearStorageData?.({
          storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers'],
        }),
        session.clearCache?.(),
        session.clearAuthCache?.(),
      ]);
    } catch {
      /* The session may already be gone during app shutdown/crash teardown. */
    }
  };

  const scheduleLoadTimer = (panel: ActivePanel): void => {
    clearLoadTimer(panel);
    panel.loadTimer = setTimeout(() => {
      panel.loadTimer = undefined;
      if (panel.tornDown || active !== panel) return;
      if (!panel.state.loading) return;
      try {
        panel.web.stop?.();
      } catch {
        /* renderer may already be gone */
      }
      panel.state.loading = false;
      panel.state.status = 'error';
      panel.state.error = 'timeout';
      hideView(panel);
      emitState(panel);
    }, loadTimeoutMs);
    panel.loadTimer.unref?.();
  };

  const hideView = (panel: ActivePanel): void => {
    if (panel.tornDown) return;
    panel.visible = false;
    try {
      panel.view.setVisible(false);
    } catch {
      /* view already detached */
    }
  };

  const showView = (panel: ActivePanel): void => {
    if (panel.tornDown || !panel.bounds) return;
    try {
      panel.view.setBounds(panel.bounds);
      panel.visible = true;
      panel.view.setVisible(true);
    } catch {
      /* view already detached */
    }
  };

  const updateNavigationState = (panel: ActivePanel): void => {
    try {
      panel.state.canGoBack = panel.web.canGoBack?.() === true;
    } catch {
      panel.state.canGoBack = false;
    }
    try {
      panel.state.canGoForward = panel.web.canGoForward?.() === true;
    } catch {
      panel.state.canGoForward = false;
    }
  };

  const teardown = (panel: ActivePanel, announceClosed: boolean): Promise<void> => {
    if (panel.tornDown) return panel.teardown;
    panel.tornDown = true;
    clearLoadTimer(panel);
    if (active === panel) active = undefined;
    for (const dispose of panel.cleanup.splice(0)) {
      try {
        dispose();
      } catch {
        /* late teardown after owner destruction */
      }
    }
    panel.releaseMemory();
    try {
      if (!panel.owner.isDestroyed()) panel.owner.contentView.removeChildView(panel.view);
    } catch {
      /* owner or child view may already be gone */
    }
    try {
      panel.web.removeAllListeners?.();
      if (!panel.web.isDestroyed?.()) panel.web.close();
    } catch {
      /* crash teardown can finish while the renderer is gone */
    }
    if (announceClosed) {
      sendState(panel.owner, {
        ...emptyState(panel.profileId),
        url: null,
        title: '',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        status: 'closed',
      });
    }
    panel.teardown = clearSession(panel.session);
    return panel.teardown;
  };

  const releaseActive = (announceClosed: boolean): Promise<void> => {
    const current = active;
    if (!current) return Promise.resolve();
    return teardown(current, announceClosed);
  };

  function bindSession(panel: ActivePanel): void {
    const { session, web, view, owner } = panel;
    const sessionEvents = session as unknown as {
      on?: (event: string, listener: (...args: never[]) => void) => void;
      removeListener?: (event: string, listener: (...args: never[]) => void) => void;
    };
    const onSession = (event: string, listener: (...args: never[]) => void) => {
      if (typeof sessionEvents.on !== 'function') return;
      sessionEvents.on(event, listener);
      panel.cleanup.push(() => sessionEvents.removeListener?.(event, listener));
    };

    if (typeof session.setPermissionRequestHandler === 'function') {
      session.setPermissionRequestHandler((_webContents, _permission, callback) => {
        pushNotice(panel, 'permission-denied', panel.state.url);
        callback(false);
      });
    }
    if (typeof session.setPermissionCheckHandler === 'function') {
      session.setPermissionCheckHandler(() => false);
    }

    onSession('will-download', (event: { preventDefault?: () => void }) => {
      event.preventDefault?.();
      pushNotice(panel, 'download-blocked', panel.state.url);
    });

    const requestFilter = { urls: ['*://*/*'] };
    if (typeof session.webRequest?.onBeforeRequest === 'function') {
      session.webRequest.onBeforeRequest(requestFilter, (details, callback) => {
        void (async () => {
          if (panel.tornDown) return callback({ cancel: false });
          const result = await policy.validateResource(details.url);
          if (panel.tornDown) return callback({ cancel: false });
          if (result.ok) return callback({ cancel: false });
          pushNotice(panel, 'navigation-blocked', externalTarget(details.url)?.href ?? null);
          callback({ cancel: true });
        })();
      });
    }

    if (typeof session.webRequest?.onCompleted === 'function') {
      session.webRequest.onCompleted(requestFilter, (details) => {
        if (panel.tornDown) return;
        if (details.resourceType !== 'mainFrame') return;
        if (details.statusCode < 400) return;
        panel.state.loading = false;
        panel.state.status = 'error';
        panel.state.error =
          details.statusCode === 401 || details.statusCode === 403 ? 'embed-denied' : 'http-error';
        hideView(panel);
        emitState(panel);
      });
    }

    web.setWindowOpenHandler?.(({ url }: { url: string }) => {
      pushNotice(panel, 'popup-blocked', externalTarget(url)?.href ?? null);
      return { action: 'deny' };
    });

    web.on?.('will-navigate', (event: Electron.Event, url: string) => {
      if (panel.tornDown) return;
      const check = checkWebPanelNavigation(url);
      if (!check.ok) {
        event.preventDefault();
        pushNotice(panel, 'navigation-blocked', externalTarget(url)?.href ?? null);
      }
    });
    web.on?.('will-redirect', (event: Electron.Event, url: string) => {
      if (panel.tornDown) return;
      const check = checkWebPanelNavigation(url);
      if (!check.ok) {
        event.preventDefault();
        pushNotice(panel, 'navigation-blocked', externalTarget(url)?.href ?? null);
      }
    });
    web.on?.(
      'will-frame-navigate',
      (event: { preventDefault: () => void; isMainFrame?: boolean; url?: string }) => {
        if (panel.tornDown || !event.url) return;
        const check = checkWebPanelNavigation(event.url);
        if (!check.ok) {
          event.preventDefault();
          pushNotice(panel, 'navigation-blocked', null);
        }
      },
    );
    web.on?.('will-attach-webview', (event: Electron.Event) => {
      event.preventDefault();
    });
    web.on?.('will-prevent-unload', (event: Electron.Event) => {
      event.preventDefault();
    });

    web.on?.('did-start-loading', () => {
      if (panel.tornDown) return;
      panel.state.loading = true;
      panel.state.status = 'loading';
      panel.state.error = null;
      scheduleLoadTimer(panel);
      emitState(panel);
    });

    web.on?.('did-stop-loading', () => {
      if (panel.tornDown) return;
      clearLoadTimer(panel);
      panel.state.loading = false;
      if (panel.state.status === 'loading') panel.state.status = 'ready';
      panel.state.url = safeUrl(web.getURL?.()) ?? panel.state.url;
      updateNavigationState(panel);
      emitState(panel);
    });

    web.on?.('did-finish-load', () => {
      if (panel.tornDown) return;
      clearLoadTimer(panel);
      panel.state.loading = false;
      if (panel.state.status === 'loading') panel.state.status = 'ready';
      panel.state.url = safeUrl(web.getURL?.()) ?? panel.state.url;
      updateNavigationState(panel);
      emitState(panel);
    });

    const onNavigated = (_event: Electron.Event, url?: string) => {
      if (panel.tornDown) return;
      const next = safeUrl(url) ?? safeUrl(web.getURL?.());
      if (next) panel.state.url = next;
      updateNavigationState(panel);
      emitState(panel);
    };
    web.on?.('did-navigate', onNavigated);
    web.on?.('did-navigate-in-page', onNavigated);

    web.on?.('page-title-updated', (event: { preventDefault?: () => void }, title: string) => {
      event.preventDefault?.();
      if (panel.tornDown) return;
      panel.state.title = sanitizeTitle(title);
      emitState(panel);
    });

    web.on?.(
      'did-fail-load',
      (
        _event: Electron.Event,
        errorCode: number,
        _description: string,
        _validatedURL: string,
        isMainFrame?: boolean,
      ) => {
        if (panel.tornDown) return;
        if (isMainFrame === false) return;
        if (errorCode === -3) return;
        clearLoadTimer(panel);
        panel.state.loading = false;
        panel.state.status = 'error';
        panel.state.error = loadErrorCode(errorCode);
        hideView(panel);
        emitState(panel);
      },
    );

    web.on?.('render-process-gone', () => {
      if (panel.tornDown) return;
      clearLoadTimer(panel);
      const lastUrl = panel.state.url;
      panel.state.loading = false;
      panel.state.status = 'error';
      panel.state.error = 'crashed';
      hideView(panel);
      const snapshot: WebPanelState = { ...panel.state, notice: null };
      retryTarget =
        lastUrl && stillValid(owner, panel.profileId, panel.generation)
          ? {
              owner,
              profileId: panel.profileId,
              generation: panel.generation,
              url: lastUrl,
              bounds: panel.bounds,
            }
          : null;
      sendState(owner, snapshot);
      void teardown(panel, false);
    });

    view.setVisible(false);
    owner.contentView.addChildView(view);
    panel.cleanup.push(() => {
      /* owner child removal is handled by teardown after listeners detach */
    });
    const onOwnerClosed = () => {
      void teardown(panel, false);
    };
    owner.on?.('closed', onOwnerClosed);
    panel.cleanup.push(() => owner.removeListener?.('closed', onOwnerClosed));
  }

  function safeUrl(raw: unknown): string | null {
    if (typeof raw !== 'string' || !raw) return null;
    const check = checkWebPanelNavigation(raw);
    return check.ok ? check.url.href : null;
  }

  async function createAndLoad(
    owner: BrowserWindow,
    profileId: string,
    generation: number,
    url: string,
    bounds: Rectangle | null,
    revisionAtStart: number,
  ): Promise<WebPanelState | null> {
    if (!stillValid(owner, profileId, generation)) return null;
    if (revisionAtStart !== revision) return null;
    const partition = `web-panel-${profileId}-${++partitionSeq}`;
    const view = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        safeDialogs: true,
        spellcheck: false,
      },
    });
    const web = view.webContents;
    const panel: ActivePanel = {
      owner,
      profileId,
      generation,
      view,
      web,
      session: web.session,
      state: {
        profileId,
        url,
        title: '',
        loading: true,
        canGoBack: false,
        canGoForward: false,
        status: 'loading',
        error: null,
        notice: null,
      },
      bounds,
      visible: false,
      revision: revisionAtStart,
      cleanup: [],
      releaseMemory: registerMemoryWebContents(web, 'web-panel', `web-panel-${profileId}`),
      loadTimer: undefined,
      tornDown: false,
      teardown: Promise.resolve(),
    };
    bindSession(panel);
    active = panel;
    if (bounds) {
      try {
        view.setBounds(bounds);
      } catch {
        /* bounds may be rejected while hidden */
      }
    }
    scheduleLoadTimer(panel);
    emitState(panel);
    try {
      const loading = web.loadURL(url);
      if (loading && typeof loading.catch === 'function') {
        void loading.catch(() => {
          if (panel.tornDown || active !== panel) return;
          if (panel.state.status !== 'error') {
            panel.state.loading = false;
            panel.state.status = 'error';
            panel.state.error = 'embed-denied';
            hideView(panel);
            emitState(panel);
          }
        });
      }
    } catch {
      panel.state.loading = false;
      panel.state.status = 'error';
      panel.state.error = 'embed-denied';
      hideView(panel);
      emitState(panel);
    }
    showView(panel);
    updateNavigationState(panel);
    return { ...panel.state };
  }

  ipcMain.handle(WebPanelChannels.OPEN, async (event, raw: unknown) => {
    const parsed = WebPanelOpenRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页请求' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const { profileId, url } = parsed.data;
    const generation = profileGeneration(owner, profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const token = ++revision;
    retryTarget = null;
    await releaseActive(false);
    if (!stillValid(owner, profileId, generation) || token !== revision)
      return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const check = await policy.validate(url);
    if (token !== revision)
      return fail({ code: 'WEB_PANEL_SUPERSEDED', message: '请求已被新的网页请求替代' });
    if (!check.ok) return blocked(check.code);
    if (!stillValid(owner, profileId, generation) || token !== revision)
      return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const bounds = clampBounds(parsed.data.bounds, owner);
    lastTargetUrl = check.url.href;
    const state = await createAndLoad(owner, profileId, generation, check.url.href, bounds, token);
    if (!state) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    return ok(state);
  });

  ipcMain.handle(WebPanelChannels.LAYOUT, async (event, raw: unknown) => {
    const parsed = WebPanelLayoutRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页布局' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const generation = profileGeneration(owner, parsed.data.profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const panel = active;
    if (!panel || panel.profileId !== parsed.data.profileId || panel.generation !== generation)
      return ok(null);
    panel.bounds = parsed.data.bounds ? clampBounds(parsed.data.bounds, owner) : null;
    if (!panel.bounds || panel.state.error) hideView(panel);
    else showView(panel);
    return ok({ ...panel.state });
  });

  ipcMain.handle(WebPanelChannels.NAVIGATE, async (event, raw: unknown) => {
    const parsed = WebPanelNavigateRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页导航请求' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const generation = profileGeneration(owner, parsed.data.profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const { action } = parsed.data;
    const panel = active;
    if (!panel || panel.profileId !== parsed.data.profileId) {
      if (action === 'reload' && retryTarget && retryTarget.profileId === parsed.data.profileId) {
        const target = retryTarget;
        retryTarget = null;
        const token = ++revision;
        const check = await policy.validate(target.url);
        if (!check.ok) return blocked(check.code);
        if (!stillValid(owner, parsed.data.profileId, generation) || token !== revision)
          return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
        const state = await createAndLoad(
          owner,
          parsed.data.profileId,
          generation,
          check.url.href,
          target.bounds,
          token,
        );
        return state ? ok(state) : fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
      }
      return fail({ code: 'WEB_PANEL_CLOSED', message: '网页面板已关闭' });
    }
    if (panel.tornDown || panel.web.isDestroyed?.()) {
      const current = active;
      if (current) void teardown(current, false);
      return fail({ code: 'WEB_PANEL_CLOSED', message: '网页面板已关闭' });
    }
    if (action === 'back') {
      if (panel.web.canGoBack?.()) panel.web.goBack?.();
    } else if (action === 'forward') {
      if (panel.web.canGoForward?.()) panel.web.goForward?.();
    } else {
      panel.state.error = null;
      panel.state.status = 'loading';
      panel.state.loading = true;
      scheduleLoadTimer(panel);
      showView(panel);
      emitState(panel);
      panel.web.reload?.();
    }
    updateNavigationState(panel);
    return ok({ ...panel.state });
  });

  ipcMain.handle(WebPanelChannels.CLOSE, async (event, raw: unknown) => {
    const parsed = WebPanelProfileRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页请求' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const generation = profileGeneration(owner, parsed.data.profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    revision++;
    retryTarget = null;
    lastTargetUrl = null;
    await releaseActive(true);
    return ok(null);
  });

  ipcMain.handle(WebPanelChannels.QUOTE, async (event, raw: unknown) => {
    const parsed = WebPanelProfileRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页请求' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const generation = profileGeneration(owner, parsed.data.profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const panel = active;
    if (!panel || panel.profileId !== parsed.data.profileId || panel.tornDown)
      return fail({ code: 'WEB_PANEL_CLOSED', message: '网页面板已关闭' });
    if (panel.web.isDestroyed?.())
      return fail({ code: 'WEB_PANEL_CLOSED', message: '网页面板已关闭' });
    try {
      const result = (await panel.web.executeJavaScript(SELECTION_PROBE)) as
        | { selection?: unknown }
        | undefined;
      if (!stillValid(owner, parsed.data.profileId, generation) || active !== panel)
        return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
      const url = safeUrl(panel.web.getURL?.()) ?? safeUrl(panel.state.url);
      if (!url) return blocked('invalid-url');
      return ok({
        url,
        title: sanitizeTitle(panel.state.title || panel.web.getTitle?.()),
        selection: sanitizeSelection(result?.selection),
      });
    } catch {
      return fail({ code: 'WEB_PANEL_QUOTE_FAILED', message: '无法读取当前选文' });
    }
  });

  ipcMain.handle(WebPanelChannels.OPEN_EXTERNAL, async (event, raw: unknown) => {
    const parsed = WebPanelOpenExternalRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的网页请求' });
    const owner = requireOwner(event);
    if (!owner) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const generation = profileGeneration(owner, parsed.data.profileId);
    if (generation === null) return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    const rawUrl =
      parsed.data.url ??
      (active?.profileId === parsed.data.profileId ? active.state.url : null) ??
      retryTarget?.url ??
      (lastTargetUrl && stillValid(owner, parsed.data.profileId, generation)
        ? lastTargetUrl
        : null);
    const target = externalTarget(rawUrl);
    if (!target) return blocked('blocked-protocol');
    if (active && active.profileId !== parsed.data.profileId)
      return fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    try {
      await openExternal(target.href);
      return ok({ opened: true as const });
    } catch {
      return fail({ code: 'EXTERNAL_OPEN_FAILED', message: '无法打开系统浏览器' });
    }
  });

  return {
    dispose() {
      revision++;
      retryTarget = null;
      lastTargetUrl = null;
      const current = active;
      if (!current) return;
      void teardown(current, false);
    },
  };
}
