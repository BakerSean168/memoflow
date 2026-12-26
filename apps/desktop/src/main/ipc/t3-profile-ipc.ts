import { t3ProfilePartition } from '../profile/profile-partition';
import { bindT3Web, hasSecureCatalog } from './t3-web-bridge';
import { workspaceWindows, tabKey } from '../runtime/t3-workspace-tabs';
import path from 'node:path';
import { resolvePreloadPath } from '../utils/resolve-preload-path';
import { bindReferences } from './t3-references';
import { chatCss, installChatControls } from './t3-chat-chrome';
import { ipcMain, shell, WebContentsView, type BrowserWindow } from 'electron';
import { AIChannels, ProfileIdSchema } from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { z } from 'zod';
import type { DesktopProfileRuntimeManager } from '../profile/desktop-profile-runtime-manager';
import type { T3ProfileConnection } from '../runtime/t3-profile';

const layout = z.strictObject({
  profileId: ProfileIdSchema,
  captureOnly: z.literal(true).optional(),
  preload: z.literal(true).optional(),
  surface: z.enum(['chat', 'providers', 'tools']),
  language: z.enum(['en', 'zh']).optional(),
  bounds: z
    .strictObject({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .nullable(),
});
type Layout = z.infer<typeof layout>;

/**
 * Persistent Chromium partition scoped to one local Profile, kept apart from
 * the main window's `persist:profile-*` partition and from every other Profile.
 *
 * This is what makes the T3 client settings (`localStorage`, e.g. the remote
 * environment list) and the T3 session cookie survive a restart. It is a
 * Profile-owned boundary, not a per-view one:
 * - switching Profile destroys the view and its pages, the partition (and its
 *   cookie jar) stays on disk for when that Profile is reopened;
 * - deleting a Profile schedules both sibling partition directories for cold-start cleanup.
 */
export { t3ProfilePartition };

// Electron keeps only the last listener per session. An old view must not detach its successor.
const requestOwners = new WeakMap<Electron.Session, () => void>();

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function clipBounds(
  bounds: NonNullable<Layout['bounds']>,
  zoom: number,
  size: Electron.Rectangle,
) {
  const x = Math.max(0, Math.ceil(bounds.x * zoom));
  const y = Math.max(0, Math.ceil(bounds.y * zoom));
  const width = Math.min(size.width, Math.floor((bounds.x + bounds.width) * zoom)) - x;
  const height = Math.min(size.height, Math.floor((bounds.y + bounds.height) * zoom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function openHttps(url: string) {
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' || target.username || target.password) return;
  void shell.openExternal(target.href).catch(() => undefined);
}

/**
 * How long the workspace has to stay mounted before the native view is shown.
 *
 * The embedded SPA re-renders right after its bootstrap (routing, hydration,
 * client settings), so the first mount can be gone again a tick later; showing
 * the native view then leaves the empty "设置 → AI" surface of #1929. The window
 * is short because the surface is still hidden and nothing else waits on it.
 */
export const READINESS_STABLE_MS = 400;
/** Sampling interval of the readiness gate. */
const READINESS_SAMPLE_MS = 50;
/** Upper bound on the whole gate, unchanged from the previous implementation. */
const READINESS_TIMEOUT_MS = 30_000;

/**
 * Page-side readiness probe for one embedded T3 workspace, evaluated inside the
 * view that is still hidden.
 *
 * It must not resolve on the first moment the workspace node exists: the
 * embedded SPA re-renders right after its bootstrap (routing, hydration, client
 * settings), so a one-shot observer latches on a transient mount and the native
 * view is then shown over a document that no longer renders that workspace —
 * the empty "设置 → AI" surface reported in #1929. The workspace therefore has to
 * stay mounted for {@link READINESS_STABLE_MS}, and while the document is
 * measurable it also has to keep a non-zero box, which rejects a mounted but
 * collapsed mount point.
 *
 * Sampling uses timers, never animation frames: the view is hidden until it is
 * shown, and a hidden or occluded page produces no frames, so anything driven
 * by `requestAnimationFrame` would never settle here.
 */
function workspaceReadiness(selector: string) {
  return `const readiness = new Promise((resolve) => {
    const selector = ${JSON.stringify(selector)};
    const step = ${READINESS_SAMPLE_MS};
    // The first sample counts immediately, so the window needs one extra sample
    // to span the whole stability interval.
    const stable = ${Math.ceil(READINESS_STABLE_MS / READINESS_SAMPLE_MS) + 1};
    let hits = 0;
    let state = 'splash';
    let done = false;
    let timer;
    // A hidden view has no layout size until Chromium sizes it, so a zero box
    // there proves nothing about the workspace. Judge the box only when the
    // document itself is measurable; otherwise require the mount point to be
    // attached and laid out (getClientRects), which is all that can be observed
    // while the surface is still hidden.
    const classify = () => {
      if (document.getElementById('boot-shell')) return 'splash';
      const node = document.querySelector(selector);
      if (!node || !node.isConnected || node.getClientRects().length === 0) return 'absent';
      const root = document.documentElement;
      if (!root || root.clientWidth <= 0 || root.clientHeight <= 0) return 'unmeasured';
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0 ? 'laid-out' : 'collapsed';
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      resolve(value);
    };
    const sample = () => {
      timer = undefined;
      if (done) return;
      state = classify();
      hits = state === 'laid-out' || state === 'unmeasured' ? hits + 1 : 0;
      if (hits >= stable) return finish({ ready: true, state, samples: hits });
      timer = setTimeout(sample, step);
    };
    const deadline = setTimeout(
      () => finish({ ready: false, state, samples: hits }),
      ${READINESS_TIMEOUT_MS},
    );
    sample();
  });
`;
}

/**
 * The page script `prepare()` evaluates.
 *
 * It has to be self-invoking. An arrow function that is only *defined* never
 * runs the gate, and `executeJavaScript` cannot serialize a function back, so
 * `prepare()` rejected on every platform and no native surface was ever shown:
 * that is the #1931 regression behind Nightly run 52002636895. The wrapper also
 * keeps the gate's declarations out of the page's script scope, which matters
 * because every `prepare()` of a reused page evaluates it again.
 */
export function workspaceReadinessScript(selector: string, controls = '') {
  return `(() => {
${controls}
${workspaceReadiness(selector)}
return readiness;
})()`;
}

export function createViews(
  owner: BrowserWindow,
  connection: T3ProfileConnection,
  profileId: string,
  isCurrentProfile: () => boolean = () => true,
  currentIdentity: () => string | null = () => null,
) {
  // The partition is the Profile's persistent one, so settings and the remote
  // environment list survive a restart; every page of one view shares it.
  const partition = t3ProfilePartition(profileId);
  const pages = new Map<Layout['surface'], WebContentsView>();
  const pageIds = new Set<number>();
  const webRequestSessions = new Set<Electron.Session>();
  let authenticated: Promise<void> | undefined;
  let disposed = false;
  let active: Electron.WebContents | undefined;
  let cancelPopup: (() => void) | undefined;
  let authFailure: Layout['surface'] | undefined;
  let reauthInFlight: Deferred<void> | undefined;
  let reauthTimer: ReturnType<typeof setTimeout> | undefined;
  let reauthAttempts = 0;
  let reauthBackoffUntil = 0;
  // Bounded exponential backoff, then a cooldown ceiling so a persistent
  // upstream 401 cannot turn into an unbounded re-authentication storm.
  const reauthDelays = [250, 1_000, 2_500, 5_000];
  const reauthCooldown = 30_000;
  const reauthExhausted = () => reauthAttempts >= reauthDelays.length;
  const isLocal = (url: string) => {
    const target = URL.parse(url);
    return target?.protocol === 'http:' && target.origin === connection.httpBaseUrl;
  };
  // `/ws` is the T3 event socket; `/api/*` is every authenticated HTTP call.
  const isAuthPath = (url: string) => {
    if (!isLocal(url)) return false;
    const pathname = URL.parse(url)?.pathname ?? '';
    return pathname === '/ws' || pathname.startsWith('/api/');
  };
  const isActive = (web: Electron.WebContents) =>
    active === web &&
    !disposed &&
    !connection.signal.aborted &&
    !owner.isDestroyed() &&
    !web.isDestroyed() &&
    isCurrentProfile() &&
    isLocal(web.getURL());
  function closePage(surface: Layout['surface'], page: WebContentsView) {
    pages.delete(surface);
    pageIds.delete(page.webContents.id);
    if (!owner.isDestroyed()) owner.contentView.removeChildView(page);
    if (!page.webContents.isDestroyed()) page.webContents.close();
  }
  function onRequestCompleted(details: Electron.OnCompletedListenerDetails) {
    if (disposed || connection.signal.aborted || !isCurrentProfile()) return;
    if (details.statusCode !== 401 || !isAuthPath(details.url)) return;
    // The session is shared by every page, but only pages this view still owns
    // may trigger a refresh. The `webContents` binding is absent for some
    // synthetic events; fall back to the session partition then.
    if (
      details.webContentsId !== undefined
        ? !pageIds.has(details.webContentsId)
        : !details.webContents || !pageIds.has(details.webContents.id)
    )
      return;
    const surface =
      [...pages].find(([, page]) => page.webContents.id === details.webContentsId)?.[0] ?? 'chat';
    void reauthenticate(surface, details).catch(() => undefined);
  }
  function scheduleReauth(surface: Layout['surface']) {
    if (disposed || connection.signal.aborted || !isCurrentProfile()) return;
    if (reauthTimer) return;
    const wait = Math.max(0, reauthBackoffUntil - Date.now());
    reauthTimer = setTimeout(() => {
      reauthTimer = undefined;
      void reauthenticate(surface).catch(() => undefined);
    }, wait);
  }
  // Single-flight: concurrent 401s (and overlapping retries) share one
  // `connection.authenticate` call; only its failure starts the backoff.
  function reauthenticate(
    surface: Layout['surface'],
    trigger?: Electron.OnCompletedListenerDetails,
  ): Promise<void> {
    if (disposed || connection.signal.aborted || !isCurrentProfile()) return Promise.resolve();
    if (reauthInFlight) return reauthInFlight.promise;
    if (Date.now() < reauthBackoffUntil) {
      scheduleReauth(surface);
      return Promise.reject(new Error('T3 authentication retry pending'));
    }
    // User-visible failure is cleared once another attempt starts; a still
    // broken session sets it again when this attempt fails.
    authFailure = undefined;
    const session = trigger?.webContents?.session ?? pages.get(surface)?.webContents.session;
    if (!session) return Promise.resolve();
    const pending = connection.authenticate(session);
    const flight = deferred<void>();
    reauthInFlight = flight;
    const release = () => {
      if (reauthInFlight === flight) reauthInFlight = undefined;
    };
    pending.then(
      () => {
        reauthAttempts = 0;
        reauthBackoffUntil = 0;
        authFailure = undefined;
        release();
        flight.resolve();
      },
      (error: unknown) => {
        reauthAttempts++;
        reauthBackoffUntil = Date.now() + (reauthDelays[reauthAttempts - 1] ?? reauthCooldown);
        authFailure = surface;
        release();
        if (!disposed && !connection.signal.aborted && isCurrentProfile()) {
          scheduleReauth(surface);
        }
        flight.reject(error);
      },
    );
    return flight.promise;
  }
  function destroy() {
    if (disposed) return;
    disposed = true;
    for (const session of webRequestSessions) {
      if (requestOwners.get(session) !== destroy) continue;
      session.webRequest.onCompleted(null);
      requestOwners.delete(session);
    }
    webRequestSessions.clear();
    workspaceWindows.delete(connection);
    cancelPopup?.();
    clearTimeout(reauthTimer);
    reauthTimer = undefined;
    authFailure = undefined;
    connection.signal.removeEventListener('abort', destroy);
    owner.removeListener('closed', destroy);
    if (!owner.isDestroyed()) owner.webContents.removeListener('did-start-navigation', onNavigate);
    for (const page of pages.values()) {
      if (!owner.isDestroyed()) owner.contentView.removeChildView(page);
      if (!page.webContents.isDestroyed()) page.webContents.close();
    }
    pages.clear();
    pageIds.clear();
  }
  function onNavigate(_event: Electron.Event, _url: string, inPlace: boolean, main: boolean) {
    if (main && !inPlace) destroy();
  }
  owner.webContents.on('did-start-navigation', onNavigate);
  owner.once('closed', destroy);
  connection.signal.addEventListener('abort', destroy, { once: true });

  // The native pages are separate renderers: without these listeners a wedged
  // or crashed T3 document only shows up as a surface that never appears. The
  // packaged smoke attaches the main-process log, so report it there.
  function watchPageHealth(surface: Layout['surface'], web: Electron.WebContents) {
    web.on('render-process-gone', (_event, details) => {
      console.warn('[t3-profile] T3 renderer exited', {
        surface,
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });
    web.on('unresponsive', () =>
      console.warn('[t3-profile] T3 renderer unresponsive', { surface }),
    );
    web.on('responsive', () =>
      console.warn('[t3-profile] T3 renderer responsive again', { surface }),
    );
  }
  async function captureChat() {
    const web = pages.get('chat')?.webContents;
    if (!web || !isActive(web)) return null;
    const frame = await web.capturePage(undefined, { stayHidden: true });
    return frame.isEmpty() ? null : frame.toDataURL();
  }
  function hide() {
    active = undefined;
    cancelPopup?.();
    for (const page of pages.values()) page.setVisible(false);
  }
  async function syncLanguage(web: Electron.WebContents, language: Layout['language']) {
    if (!language) return;
    await web.executeJavaScript(`(async () => {
      const key = 't3code:client-settings:v1';
      const language = ${JSON.stringify(language)};
      const persisted = await window.memoFlowT3?.getClientSettings();
      let settings = persisted;
      try {
        settings ??= JSON.parse(localStorage.getItem(key) || '{}') ?? {};
      } catch (error) {
        // Corrupt settings JSON: reset to {} but keep a diagnostic trail instead of
        // silently discarding the parse failure.
        console.warn('[t3-profile] failed to parse client settings, resetting to {}', error);
        settings = {};
      }
      // A new loopback port has fresh localStorage. Keep both copies in sync even
      // when the language already matches, including migration from browser storage.
      const next = { ...settings, language };
      const serialized = JSON.stringify(next);
      if (!persisted || settings.language !== language) {
        await window.memoFlowT3?.setClientSettings(next);
      }
      if (localStorage.getItem(key) === serialized) return;
      localStorage.setItem(key, serialized);
      window.dispatchEvent(new CustomEvent('t3code:local_storage_change', { detail: { key } }));
    })()`);
  }
  async function prepare(
    surface: Layout['surface'],
    language?: Layout['language'],
    bounds?: Electron.Rectangle,
  ) {
    if (disposed || !isCurrentProfile()) return;
    let page = pages.get(surface);
    if (!page) {
      page = new WebContentsView({
        webPreferences: {
          partition,
          preload: path.join(path.dirname(resolvePreloadPath(__dirname)), 't3-references.cjs'),
          additionalArguments: [
            '--memoflow-t3-origin=' + connection.httpBaseUrl,
            ...(surface === 'chat' ? ['--memoflow-t3-chat'] : []),
            ...(hasSecureCatalog() ? ['--memoflow-t3-secure-catalog'] : []),
          ],
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      page.setVisible(false);
      pages.set(surface, page);
      owner.contentView.addChildView(page);
      const web = page.webContents;
      pageIds.add(web.id);
      watchPageHealth(surface, web);
      bindT3Web(
        web,
        owner,
        connection,
        () => !disposed && pages.get(surface)?.webContents === web && isCurrentProfile(),
        () => isActive(web),
        () => reauthenticate(surface),
      );
      // Every page shares this Profile's persistent partition, so the listener is
      // registered once per session; a 401 on `/ws` or `/api/*` means the T3
      // cookie is gone and the bootstrap session must be re-established.
      if (!webRequestSessions.has(web.session)) {
        webRequestSessions.add(web.session);
        requestOwners.set(web.session, destroy);
        web.session.webRequest.onCompleted({ urls: [connection.httpBaseUrl + '/*'] }, (details) => {
          onRequestCompleted(details);
        });
      }
      web.setWindowOpenHandler(({ url, postBody }) => {
        if (postBody || !isActive(web)) return { action: 'deny' };
        if (url !== 'about:blank' && url !== '') {
          openHttps(url);
          return { action: 'deny' };
        }
        // T3 reserves a blank tab before consent, then navigates it via location.href
        // or a noreferrer anchor. Never load the provider in Electron.
        cancelPopup?.();
        return {
          action: 'allow',
          createWindow(options) {
            const popup = new WebContentsView(options);
            const child = popup.webContents;
            child.setWindowOpenHandler(() => ({ action: 'deny' }));
            const expire = setTimeout(close, 60_000);
            function forget() {
              clearTimeout(expire);
              if (cancelPopup === close) cancelPopup = undefined;
            }
            function close() {
              forget();
              if (!popup.webContents.isDestroyed()) popup.webContents.close();
            }
            cancelPopup = close;
            child.once('destroyed', forget);
            child.on('will-frame-navigate', (event) => {
              event.preventDefault();
              if (!event.isMainFrame || event.url === 'about:blank' || cancelPopup !== close)
                return;
              forget();
              if (isActive(web)) openHttps(event.url);
              // Let Chromium finish cancelling the navigation before closing its frame.
              setImmediate(close);
            });
            return child;
          },
        };
      });
      web.on('will-navigate', (event, url) => {
        if (!isLocal(url)) event.preventDefault();
      });
      web.on('will-redirect', (event, url) => {
        if (!isLocal(url)) event.preventDefault();
      });
      if (surface === 'chat') {
        workspaceWindows.set(connection, {
          isLive(threadId) {
            if (!connection.environmentId || !isActive(web)) return false;
            const path = new URL(web.getURL()).pathname;
            return (
              path ===
              '/' +
                encodeURIComponent(connection.environmentId) +
                '/' +
                encodeURIComponent(threadId)
            );
          },
          async snapshot(operation) {
            const action = operation === 'workspace_get_active_tab' ? 'activeKeys' : 'tabKeys';
            const identity = currentIdentity();
            if (!identity || !isActive(web)) throw new Error('FORBIDDEN');
            const keys = await owner.webContents.executeJavaScript(
              'window.memoFlowReferenceLookup?.(' +
                JSON.stringify({ action }) +
                ',' +
                JSON.stringify(identity) +
                ')',
            );
            if (identity !== currentIdentity() || !isActive(web)) throw new Error('FORBIDDEN');
            return z.array(tabKey).max(30).parse(keys);
          },
        });
        bindReferences(web, owner.webContents, () => isActive(web), currentIdentity);
      }
      // The readiness gate below measures the workspace node, so the still-hidden
      // view is sized the way `show()` will size it. A view that never received
      // bounds has a 0×0 document, where every box would measure zero.
      if (bounds) page.setBounds(bounds);
      try {
        authenticated ??= connection.authenticate(web.session).catch((error) => {
          authenticated = undefined;
          throw error;
        });
        await authenticated;
        if (disposed || !isCurrentProfile()) return destroy();
        await web.loadURL(
          connection.httpBaseUrl + (surface === 'chat' ? '/' : '/settings/' + surface),
        );
        if (disposed || !isCurrentProfile()) return destroy();
        // Settings pages keep T3's own chrome: only chat mounts MemoFlow controls.
        if (surface === 'chat') await web.insertCSS(chatCss);
        if (disposed || !isCurrentProfile()) return destroy();
        await syncLanguage(web, language);
        if (disposed || !isCurrentProfile()) return destroy();
        // loadURL resolves while the upstream splash can still be the only content.
        // Keep the native view hidden until React mounts the requested workspace.
        const selector =
          surface === 'chat'
            ? '[data-workspace-area="composer"], [contenteditable="true"]'
            : '[data-workspace-area="settings"]';
        const outcome = (await web.executeJavaScript(
          workspaceReadinessScript(selector, surface === 'chat' ? installChatControls : ''),
        )) as { ready?: boolean; state?: string; samples?: number } | undefined;
        if (!outcome?.ready)
          throw new Error(
            'AI workspace readiness timed out (' +
              (outcome?.state ?? 'no-result') +
              ' after ' +
              (outcome?.samples ?? 0) +
              ' samples)',
          );
        if (outcome.state === 'unmeasured')
          console.warn('[t3-profile] T3 workspace mounted in a view without layout size', {
            surface,
          });
      } catch (error) {
        if (!disposed) closePage(surface, page);
        throw error;
      }
    }
    if (disposed || !isCurrentProfile()) return destroy();
    await syncLanguage(page.webContents, language);
    return page;
  }
  function show(surface: Layout['surface'], bounds: Electron.Rectangle, current: () => boolean) {
    const page = pages.get(surface);
    if (!page || disposed || !current()) return;
    if (active !== page.webContents) hide();
    active = page.webContents;
    page.setBounds(bounds);
    page.setVisible(true);
  }
  return {
    owner,
    connection,
    hide,
    captureChat,
    prepare,
    show,
    destroy,
    /** Rejects only while a re-authentication is backing off or exhausted. */
    get authFailure() {
      return authFailure !== undefined && reauthExhausted() ? authFailure : undefined;
    },
    get disposed() {
      return disposed;
    },
  };
}

export function registerT3ProfileIpc(
  profiles: Pick<
    DesktopProfileRuntimeManager,
    'getCurrentIdentityId' | 'getActiveProfileId' | 'getProfileGeneration' | 'openT3Session'
  >,
  mainWindow: () => BrowserWindow | null,
) {
  let views: ReturnType<typeof createViews> | undefined;
  let requested: Layout['surface'] | undefined;
  let revision = 0;
  let loading = Promise.resolve();
  ipcMain.handle(AIChannels.T3_VIEW, async (event, raw: unknown) => {
    const input = layout.safeParse(raw);
    if (!input.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的页面请求' });
    const { profileId, surface, bounds } = input.data;
    const owner = mainWindow();
    const frame = event.senderFrame;
    const generation = profiles.getProfileGeneration();
    const allowed = () =>
      !!owner &&
      !owner.isDestroyed() &&
      mainWindow() === owner &&
      event.sender === owner.webContents &&
      !!frame &&
      frame === owner.webContents.mainFrame &&
      profiles.getActiveProfileId() === profileId &&
      profiles.getProfileGeneration() === generation;
    const denied = () => fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
    if (!owner) return fail({ code: 'T3_WINDOW_PENDING', message: '主窗口尚未就绪' });
    if (!allowed()) return denied();
    const { preload, captureOnly } = input.data;
    if (captureOnly && (preload || bounds || surface !== 'chat')) return denied();
    if (preload && (surface !== 'chat' || bounds)) return denied();
    if (!preload) {
      if (!bounds && requested !== surface) return ok(null);
      if (captureOnly) {
        const request = revision;
        const target = views;
        if (!target || target.owner !== owner) return denied();
        const image = await target.captureChat().catch(() => null);
        if (request !== revision || target.disposed || target !== views || !allowed())
          return denied();
        return ok(image);
      }
      revision++;
      if (requested !== surface || !bounds) views?.hide();
      requested = bounds ? surface : undefined;
      if (!bounds) return ok(null);
    }
    const id = revision;
    const current = () => (preload || id === revision) && allowed();
    let stage = 'session';
    try {
      const connection = await profiles.openT3Session(profileId);
      if (!current() || connection.signal.aborted) return denied();
      stage = 'view';
      if (!views || views.disposed || views.owner !== owner || views.connection !== connection) {
        views?.destroy();
        views = createViews(owner, connection, profileId, allowed, () =>
          profiles.getCurrentIdentityId(),
        );
        loading = Promise.resolve();
      }
      const target = views;
      const display = loading.then(async () => {
        if (!current() || target.disposed) return;
        if (!bounds) {
          await target.prepare('chat', input.data.language);
          return;
        }
        const clipped = clipBounds(
          bounds,
          owner.webContents.getZoomFactor(),
          owner.getContentBounds(),
        );
        if (!clipped) target.hide();
        else {
          await target.prepare(surface, input.data.language, clipped);
          target.show(surface, clipped, current);
        }
      });
      loading = display.catch(() => {});
      await display;
      // A dead T3 session cannot recover by itself: surface the existing
      // failure shape so the user sees the retry control instead of a view
      // that would otherwise sit on 401 forever.
      const failed = target.authFailure;
      if (failed === surface) {
        return fail({
          code: 'T3_UNAVAILABLE',
          message: 'AI 会话已失效，请重新加载',
          stage: 'auth',
        });
      }
      return current() && !target.disposed ? ok(null) : denied();
    } catch {
      return fail({ code: 'T3_UNAVAILABLE', message: '无法加载 AI 页面', stage });
    }
  });
}
