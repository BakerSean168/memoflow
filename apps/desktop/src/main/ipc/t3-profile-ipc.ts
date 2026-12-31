import { t3ProfilePartition } from '../profile/profile-partition';
import { bindT3Web, hasSecureCatalog } from './t3-web-bridge';
import {
  bindT3StableOrigin,
  isStableOriginUrl,
  reviewT3Origin,
  T3_STABLE_ORIGIN,
  T3_STABLE_URL,
  type T3OriginRepair,
  type T3StableViewNotice,
} from './t3-stable-origin';
import { workspaceWindows, tabKey } from '../runtime/t3-workspace-tabs';
import path from 'node:path';
import { resolvePreloadPath } from '../utils/resolve-preload-path';
import { bindReferences } from './t3-references';
import { chatCss, installChatControls } from './t3-chat-chrome';
import { ipcMain, shell, WebContentsView, type BrowserWindow } from 'electron';
import {
  AIChannels,
  ProfileIdSchema,
  resolveMemoryPolicyTimings,
} from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { z } from 'zod';
import type { DesktopProfileRuntimeManager } from '../profile/desktop-profile-runtime-manager';
import type { T3ProfileConnection } from '../runtime/t3-profile';
import type { DesktopPerformanceSettings } from '../lifecycle/desktop-performance-settings';
import { createLogger } from '@memoflow/utils/logger';
import { registerMemoryWebContents } from '../utils/memory-process-registry';
import { attachRendererHealthDiagnostics } from '../utils/renderer-diagnostics';
import type { MemoryProcessCategory } from '@memoflow/desktop-contracts';

const logger = createLogger('T3ProfileIpc');

const layout = z.strictObject({
  profileId: ProfileIdSchema,
  captureOnly: z.literal(true).optional(),
  /** Transient occlusion (menu/popover over the surface), not a real departure. */
  transient: z.literal(true).optional(),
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

/**
 * Conservative page-side safety probe evaluated before an idle page is released.
 *
 * Any unrecognized/unsafe state keeps the page: an open dialog/approval, a busy
 * indicator, an upload input with files, or non-empty draft text in the chat
 * composer or focused form field. If the probe throws, the caller keeps the page.
 */
export const RECLAIM_SAFETY_PROBE = `(() => {
  try {
    const dialogs = document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]');
    if (dialogs.length > 0) return { safe: false, reason: 'dialog' };
    if (document.querySelector('[aria-busy="true"], [data-approval-pending], [data-pending-approval]'))
      return { safe: false, reason: 'busy' };
    const fileInputs = document.querySelectorAll('input[type="file"]');
    for (const input of fileInputs) {
      if (input && input.files && input.files.length > 0) return { safe: false, reason: 'upload' };
    }
    const composer = document.querySelector('[data-workspace-area="composer"] [contenteditable="true"], [contenteditable="true"]');
    if (composer && ((composer.innerText || composer.textContent || '').trim().length > 0))
      return { safe: false, reason: 'draft' };
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      const value = typeof active.value === 'string' ? active.value.trim() : '';
      if (value.length > 0) return { safe: false, reason: 'draft' };
    }
    return { safe: true };
  } catch {
    return { safe: false, reason: 'probe-error' };
  }
})()`;

/** How often an available OS memory signal is checked for early reclamation. */
const MEMORY_PRESSURE_POLL_MS = 10_000;
const PRESSURE_FREE_RATIO = 0.1;

type Surface = Layout['surface'];
type MemoryTimings = ReturnType<typeof resolveMemoryPolicyTimings>;
type SystemMemoryInfoLike = { total?: number; free?: number; available?: number };

function defaultMemoryPressure(): boolean {
  try {
    const processWithMemory = process as NodeJS.Process & {
      getSystemMemoryInfo?: () => SystemMemoryInfoLike;
    };
    const info = processWithMemory.getSystemMemoryInfo?.();
    if (!info || typeof info.total !== 'number' || info.total <= 0) return false;
    const free = typeof info.available === 'number' ? info.available : info.free;
    return typeof free === 'number' && free / info.total < PRESSURE_FREE_RATIO;
  } catch {
    return false;
  }
}

export interface CreateViewsOptions {
  performance?: DesktopPerformanceSettings;
  /** Optional OS pressure signal; absent platforms rely on time only. */
  isUnderMemoryPressure?: () => boolean;
}

interface PageState {
  view: WebContentsView;
  web: Electron.WebContents;
  loading: boolean;
  shown: boolean;
  transient: boolean;
  hiddenSince: number | undefined;
  reclaimTimer?: ReturnType<typeof setTimeout>;
  reclaimToken: number;
  releaseMemory: () => void;
}

export function createViews(
  owner: BrowserWindow,
  connection: T3ProfileConnection,
  profileId: string,
  isCurrentProfile: () => boolean = () => true,
  currentIdentity: () => string | null = () => null,
  options: CreateViewsOptions = {},
) {
  // The partition is the Profile's persistent one, so settings and the remote
  // environment list survive a restart; every page of one view shares it.
  const partition = t3ProfilePartition(profileId);
  const states = new Map<Surface, PageState>();
  const pageIds = new Set<number>();
  const webRequestSessions = new Set<Electron.Session>();
  // Stable-scheme handlers bound per partition session (#1984); unbound on destroy.
  const stableOriginSessions = new Map<Electron.Session, () => void>();
  let authenticated: Promise<void> | undefined;
  let disposed = false;
  let unsubscribePerformance: (() => void) | undefined;
  let active: Electron.WebContents | undefined;
  let cancelPopup: (() => void) | undefined;
  let authFailure: Layout['surface'] | undefined;
  // One-time upgrade notices for pages opened on a partition that moved from
  // the loopback HTTP origin to the stable scheme (#1984), per surface.
  const originNotices = new Map<Surface, () => Promise<void>>();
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
    // The page is served from the stable scheme (#1984); the T3 client then
    // talks to the real backend origin directly. Both are "local" for
    // navigation and liveness purposes.
    if (isStableOriginUrl(url)) return true;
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
  let pressureWatcher: ReturnType<typeof setInterval> | undefined;
  const defaultTimings = resolveMemoryPolicyTimings('balanced');
  const timings = (): MemoryTimings => options.performance?.snapshot.timings ?? defaultTimings;
  const pressureProvider = options.isUnderMemoryPressure ?? defaultMemoryPressure;
  const pressureAvailable = () =>
    options.isUnderMemoryPressure !== undefined ||
    typeof (process as NodeJS.Process & { getSystemMemoryInfo?: unknown }).getSystemMemoryInfo ===
      'function';

  function clearReclaimTimer(state: PageState) {
    if (state.reclaimTimer) clearTimeout(state.reclaimTimer);
    state.reclaimTimer = undefined;
    state.reclaimToken++;
  }
  function reclaimDelay(surface: Surface): number {
    const current = timings();
    return surface === 'chat' ? current.reclaimChatMs : current.reclaimSettingsMs;
  }
  function stopPressureWatcher() {
    if (!pressureWatcher) return;
    clearInterval(pressureWatcher);
    pressureWatcher = undefined;
  }
  function ensurePressureWatcher() {
    if (pressureWatcher || !pressureAvailable() || disposed) return;
    pressureWatcher = setInterval(() => {
      if (disposed) return stopPressureWatcher();
      let pressure = false;
      try {
        pressure = pressureProvider() === true;
      } catch {
        pressure = false;
      }
      if (!pressure) return;
      // System pressure advances eligible idle pages immediately, still behind
      // the same safety probe and current-page/generation checks.
      for (const [surface, state] of states) {
        if (state.loading || state.shown || state.transient || state.hiddenSince === undefined)
          continue;
        if (reclaimDelay(surface) <= 0) continue;
        clearReclaimTimer(state);
        const token = state.reclaimToken;
        void attemptReclaim(surface, state, token);
      }
    }, MEMORY_PRESSURE_POLL_MS);
    pressureWatcher.unref?.();
  }
  function scheduleReclaim(surface: Surface, state: PageState) {
    clearReclaimTimer(state);
    if (disposed || states.get(surface) !== state) return;
    if (state.loading || state.shown || state.transient || state.hiddenSince === undefined) return;
    const delaySetting = reclaimDelay(surface);
    if (delaySetting <= 0) return;
    const elapsed = Math.max(0, Date.now() - state.hiddenSince);
    const remaining = Math.max(0, delaySetting - elapsed);
    const token = state.reclaimToken;
    logger.info('T3 page reclaim scheduled', {
      surface,
      profileId,
      policy: options.performance?.policy,
      delayMs: delaySetting,
      remainingMs: remaining,
      hiddenMs: elapsed,
    });
    state.reclaimTimer = setTimeout(() => {
      state.reclaimTimer = undefined;
      void attemptReclaim(surface, state, token);
    }, remaining);
    state.reclaimTimer.unref?.();
    ensurePressureWatcher();
  }
  async function attemptReclaim(surface: Surface, state: PageState, token: number) {
    if (disposed || states.get(surface) !== state || state.reclaimToken !== token) return;
    if (state.loading || state.shown || state.transient || state.hiddenSince === undefined) return;
    const delayMs = reclaimDelay(surface);
    if (delayMs <= 0) {
      logger.info('T3 page reclaim skipped', {
        surface,
        profileId,
        reason: 'policy-disabled',
        delayMs,
        hiddenMs: Math.max(0, Date.now() - state.hiddenSince),
      });
      return;
    }
    state.reclaimTimer = undefined;
    const web = state.web;
    if (web.isDestroyed()) {
      closePage(surface, state.view);
      return;
    }
    if (typeof (web as { isLoading?: () => boolean }).isLoading === 'function' && web.isLoading()) {
      logger.info('T3 page reclaim skipped', {
        surface,
        profileId,
        reason: 'loading',
        delayMs,
        hiddenMs: Math.max(0, Date.now() - state.hiddenSince),
      });
      state.hiddenSince = Date.now();
      scheduleReclaim(surface, state);
      return;
    }
    let safe = false;
    let probeReason = 'probe-error';
    try {
      const result = (await web.executeJavaScript(RECLAIM_SAFETY_PROBE)) as
        | { safe?: unknown; reason?: unknown }
        | undefined;
      safe = result?.safe === true;
      if (!safe && typeof result?.reason === 'string') probeReason = result.reason;
    } catch {
      safe = false;
    }
    // Re-check every guard after the async probe: a show/recreate/policy change
    // during the probe must win over the stale timer.
    if (disposed || states.get(surface) !== state || state.reclaimToken !== token) return;
    if (state.loading || state.shown || state.transient || state.hiddenSince === undefined) return;
    if (reclaimDelay(surface) <= 0) return;
    const hiddenMs = Math.max(0, Date.now() - state.hiddenSince);
    if (!safe) {
      logger.info('T3 page reclaim skipped', {
        surface,
        profileId,
        reason: probeReason,
        delayMs,
        hiddenMs,
      });
      state.hiddenSince = Date.now();
      scheduleReclaim(surface, state);
      return;
    }
    logger.info('T3 page released', {
      surface,
      profileId,
      policy: options.performance?.policy,
      delayMs,
      hiddenMs,
    });
    closePage(surface, state.view);
  }
  function hidePageState(surface: Surface, state: PageState, transient: boolean) {
    if (state.web.isDestroyed()) {
      closePage(surface, state.view);
      return;
    }
    state.view.setVisible(false);
    state.shown = false;
    if (transient) {
      state.transient = true;
      clearReclaimTimer(state);
      return;
    }
    state.transient = false;
    state.hiddenSince ??= Date.now();
    if (!state.loading) scheduleReclaim(surface, state);
  }
  function closePage(surface: Surface, page: WebContentsView) {
    const state = states.get(surface);
    if (!state || state.view !== page) return;
    clearReclaimTimer(state);
    states.delete(surface);
    pageIds.delete(page.webContents.id);
    state.releaseMemory();
    if (surface === 'chat') workspaceWindows.delete(connection);
    if (active === page.webContents) {
      active = undefined;
      cancelPopup?.();
      cancelPopup = undefined;
    }
    try {
      if (!owner.isDestroyed()) owner.contentView.removeChildView(page);
    } catch {
      /* Owner or child view may already be gone during a crash teardown. */
    }
    if (!page.webContents.isDestroyed()) {
      try {
        page.webContents.removeAllListeners?.();
        page.webContents.close();
      } catch {
        /* The renderer can finish tearing down while its crash is reported. */
      }
    }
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
      [...states].find(([, state]) => state.web.id === details.webContentsId)?.[0] ?? 'chat';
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
    const session = trigger?.webContents?.session ?? states.get(surface)?.web.session;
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
    unsubscribePerformance?.();
    unsubscribePerformance = undefined;
    stopPressureWatcher();
    for (const state of states.values()) {
      clearReclaimTimer(state);
      state.releaseMemory();
    }
    for (const session of webRequestSessions) {
      if (requestOwners.get(session) !== destroy) continue;
      session.webRequest.onCompleted(null);
      requestOwners.delete(session);
    }
    webRequestSessions.clear();
    for (const unbind of stableOriginSessions.values()) unbind();
    stableOriginSessions.clear();
    workspaceWindows.delete(connection);
    cancelPopup?.();
    cancelPopup = undefined;
    clearTimeout(reauthTimer);
    reauthTimer = undefined;
    authFailure = undefined;
    connection.signal.removeEventListener('abort', destroy);
    owner.removeListener('closed', destroy);
    if (!owner.isDestroyed()) owner.webContents.removeListener('did-start-navigation', onNavigate);
    for (const state of states.values()) {
      const page = state.view;
      if (!owner.isDestroyed()) owner.contentView.removeChildView(page);
      if (!page.webContents.isDestroyed()) {
        page.webContents.removeAllListeners?.();
        page.webContents.close();
      }
    }
    states.clear();
    pageIds.clear();
    active = undefined;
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
  function watchPageHealth(surface: Layout['surface'], state: PageState) {
    const web = state.web;
    attachRendererHealthDiagnostics(web, { role: 't3-view', surface });
    web.on('render-process-gone', () => {
      // A crashed renderer cannot be reused. Drop its view so the next show
      // builds a fresh page instead of trying to display a dead WebContents.
      // closePage is idempotent, so late or duplicate crash events are safe.
      closePage(surface, state.view);
    });
  }
  async function captureChat() {
    const web = states.get('chat')?.web;
    if (!web || !isActive(web)) return null;
    const frame = await web.capturePage(undefined, { stayHidden: true });
    return frame.isEmpty() ? null : frame.toDataURL();
  }
  function hide() {
    active = undefined;
    cancelPopup?.();
    for (const [surface, state] of states) hidePageState(surface, state, false);
  }
  function hideTransient(surface: Surface) {
    const state = states.get(surface);
    if (!state) return;
    if (active === state.web) {
      active = undefined;
      cancelPopup?.();
      cancelPopup = undefined;
    }
    hidePageState(surface, state, true);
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
    language: Layout['language'],
    bounds: Electron.Rectangle,
  ) {
    if (disposed || !isCurrentProfile()) return;
    // Diagnostic trail for a failed startup: a readiness timeout closes the
    // hidden view, which used to leave "AI 页面加载失败" as the only signal.
    // Durations only; no credential, cookie or rendered content is recorded.
    const startedAt = Date.now();
    let stage: 'create' | 'authenticate' | 'load' | 'chrome' | 'language' | 'readiness' = 'create';
    const stageStarted = { value: startedAt };
    let readiness: { state: string; samples: number } | null = null;
    const mark = (next: typeof stage) => {
      stage = next;
      stageStarted.value = Date.now();
    };
    void mark;
    let state = states.get(surface);
    if (state?.web.isDestroyed()) {
      closePage(surface, state.view);
      state = undefined;
    }
    let page = state?.view;
    let pendingOrigin: T3OriginRepair | null = null;
    if (page && state) {
      clearReclaimTimer(state);
      state.loading = true;
    }
    if (!page || !state) {
      const secureCatalog = await hasSecureCatalog();
      if (disposed || connection.signal.aborted || !isCurrentProfile()) return;
      page = new WebContentsView({
        webPreferences: {
          partition,
          preload: path.join(path.dirname(resolvePreloadPath(__dirname)), 't3-references.cjs'),
          additionalArguments: [
            // The page origin is the stable scheme; the preload exposes the real
            // backend URLs to the T3 client via the desktop bootstrap (#1984).
            '--memoflow-t3-origin=' + T3_STABLE_ORIGIN,
            '--memoflow-t3-http-base=' + connection.httpBaseUrl,
            '--memoflow-t3-ws-base=' + connection.httpBaseUrl.replace(/^http:/, 'ws:'),
            ...(surface === 'chat' ? ['--memoflow-t3-chat'] : []),
            ...(secureCatalog ? ['--memoflow-t3-secure-catalog'] : []),
          ],
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      page.setVisible(false);
      owner.contentView.addChildView(page);
      const web = page.webContents;
      const category: MemoryProcessCategory =
        surface === 'chat' ? 't3-chat' : surface === 'providers' ? 't3-providers' : 't3-tools';
      state = {
        view: page,
        web,
        loading: true,
        shown: false,
        transient: false,
        hiddenSince: undefined,
        reclaimToken: 0,
        releaseMemory: registerMemoryWebContents(
          web as unknown as Parameters<typeof registerMemoryWebContents>[0],
          category,
          `t3-${surface}`,
        ),
      };
      states.set(surface, state);
      pageIds.add(web.id);
      watchPageHealth(surface, state);
      bindT3Web(
        web,
        owner,
        connection,
        () => !disposed && states.get(surface)?.web === web && isCurrentProfile(),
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
      // Serve the page (and its assets) from the stable scheme so the origin
      // never changes with the backend port (#1984). Bound once per partition.
      if (!stableOriginSessions.has(web.session)) {
        stableOriginSessions.set(
          web.session,
          bindT3StableOrigin(web.session, { httpBaseUrl: () => connection.httpBaseUrl }),
        );
      }
      // A new page on a partition from before the stable origin (#1984): its
      // encrypted catalog survives, but the DPoP key in the old loopback
      // origin's IndexedDB does not. Surface a one-time re-pairing notice
      // instead of letting the remote environment fail silently. The marker is
      // committed only once the notice has been placed on a successful reply.
      pendingOrigin = web.session?.storagePath
        ? await reviewT3Origin(web.session.storagePath)
        : null;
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
      page.setBounds(bounds);
      const stillCurrent = () => !disposed && states.get(surface) === state && !web.isDestroyed();
      try {
        mark('authenticate');
        authenticated ??= connection.authenticate(web.session).catch((error) => {
          authenticated = undefined;
          throw error;
        });
        await authenticated;
        if (disposed || !isCurrentProfile()) return destroy();
        if (!stillCurrent()) throw new Error('T3 view closed during startup');
        mark('load');
        await web.loadURL(T3_STABLE_URL + (surface === 'chat' ? '' : 'settings/' + surface));
        if (disposed || !isCurrentProfile()) return destroy();
        if (!stillCurrent()) throw new Error('T3 view closed during startup');
        mark('chrome');
        // Settings pages keep T3's own chrome: only chat mounts MemoFlow controls.
        if (surface === 'chat') await web.insertCSS(chatCss);
        if (disposed || !isCurrentProfile()) return destroy();
        if (!stillCurrent()) throw new Error('T3 view closed during startup');
        mark('language');
        await syncLanguage(web, language);
        if (disposed || !isCurrentProfile()) return destroy();
        if (!stillCurrent()) throw new Error('T3 view closed during startup');
        // loadURL resolves while the upstream splash can still be the only content.
        // Keep the native view hidden until React mounts the requested workspace.
        mark('readiness');
        const selector =
          surface === 'chat'
            ? '[data-workspace-area="composer"], [contenteditable="true"]'
            : '[data-workspace-area="settings"]';
        const outcome = (await web.executeJavaScript(
          workspaceReadinessScript(selector, surface === 'chat' ? installChatControls : ''),
        )) as { ready?: boolean; state?: string; samples?: number } | undefined;
        readiness = { state: outcome?.state ?? 'no-result', samples: outcome?.samples ?? 0 };
        if (!stillCurrent()) throw new Error('T3 view closed during startup');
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
        // Log before closePage(): the view (and its page) is torn down next.
        logger.error('T3 page prepare failed', {
          surface,
          profileId,
          stage,
          stageMs: Date.now() - stageStarted.value,
          elapsedMs: Date.now() - startedAt,
          readinessState: readiness?.state ?? null,
          readinessSamples: readiness?.samples ?? null,
          url: web.getURL(),
          error: error instanceof Error ? error.name + ': ' + error.message : String(error),
        });
        if (!disposed) closePage(surface, page);
        throw error;
      } finally {
        const currentState = states.get(surface);
        if (currentState === state) {
          currentState.loading = false;
          if (
            !currentState.shown &&
            !currentState.transient &&
            currentState.hiddenSince !== undefined
          ) {
            scheduleReclaim(surface, currentState);
          }
        }
      }
    }
    if (disposed || !isCurrentProfile()) return destroy();
    if (states.get(surface) !== state || page.webContents.isDestroyed()) {
      if (!disposed) closePage(surface, page);
      throw new Error('T3 view closed during startup');
    }
    state.loading = true;
    try {
      await syncLanguage(page.webContents, language);
    } catch (error) {
      if (!disposed) closePage(surface, page);
      throw error;
    } finally {
      const currentState = states.get(surface);
      if (currentState === state) {
        currentState.loading = false;
        if (
          !currentState.shown &&
          !currentState.transient &&
          currentState.hiddenSince !== undefined
        ) {
          scheduleReclaim(surface, currentState);
        }
      }
    }
    if (!disposed && (states.get(surface) !== state || page.webContents.isDestroyed())) {
      if (!disposed) closePage(surface, page);
      throw new Error('T3 view closed during startup');
    }
    // The notice stays pending until a successful reply consumes it, so a page
    // recreated within the same view (reclaim/crash) does not lose it.
    if (!disposed && pendingOrigin?.notice) originNotices.set(surface, pendingOrigin.commit);
    return page;
  }
  function show(
    surface: Layout['surface'],
    bounds: Electron.Rectangle,
    current: () => boolean,
  ): boolean {
    const state = states.get(surface);
    if (!state || disposed || !current()) return false;
    if (state.web.isDestroyed()) {
      closePage(surface, state.view);
      return false;
    }
    if (active !== state.web) hide();
    clearReclaimTimer(state);
    state.shown = true;
    state.transient = false;
    state.hiddenSince = undefined;
    active = state.web;
    state.view.setBounds(bounds);
    state.view.setVisible(true);
    return true;
  }
  unsubscribePerformance = options.performance?.subscribe(() => {
    if (disposed) return;
    for (const [surface, state] of states) {
      clearReclaimTimer(state);
      if (!state.loading && !state.shown && !state.transient && state.hiddenSince !== undefined) {
        scheduleReclaim(surface, state);
      }
    }
  });
  async function canReclaimAll(): Promise<boolean> {
    if (disposed) return true;
    for (const state of states.values()) {
      if (state.loading) return false;
      const web = state.web;
      if (web.isDestroyed()) continue;
      if (typeof (web as { isLoading?: () => boolean }).isLoading === 'function' && web.isLoading())
        return false;
      try {
        const result = (await web.executeJavaScript(RECLAIM_SAFETY_PROBE)) as
          | { safe?: unknown }
          | undefined;
        if (result?.safe !== true) return false;
      } catch {
        return false;
      }
      if (disposed) return true;
    }
    return true;
  }
  return {
    owner,
    connection,
    hide,
    hideTransient,
    captureChat,
    prepare,
    show,
    destroy,
    canReclaimAll,
    /** True while any native T3 page still exists (shown, hidden or loading). */
    hasPages: () => !disposed && states.size > 0,
    /** Rejects only while a re-authentication is backing off or exhausted. */
    get authFailure() {
      return authFailure !== undefined && reauthExhausted() ? authFailure : undefined;
    },
    /**
     * Consume the one-time notice for a surface (#1984). The origin marker is
     * committed here, so a notice is only ever shown once: a view that never
     * produced a reply leaves the partition unmarked and the notice pending, a
     * second show of the same surface within this view sees nothing.
     */
    takeOriginNotice(surface: Layout['surface']): T3StableViewNotice | undefined {
      if (disposed) return undefined;
      const commit = originNotices.get(surface);
      if (!commit) return undefined;
      originNotices.delete(surface);
      void commit();
      return { code: 'T3_ORIGIN_REPAIRED' };
    },
    get disposed() {
      return disposed;
    },
  };
}

export interface T3ProfileIpcOptions {
  performance?: DesktopPerformanceSettings;
  isUnderMemoryPressure?: () => boolean;
}

export interface T3ProfileIpcController {
  /** True when all loaded T3 pages can be released without losing draft/approval/upload state. */
  canHibernate(): Promise<boolean>;
  /** True while a T3 page view is attached or loading; an active service user. */
  hasActiveViews(): boolean;
}

export function registerT3ProfileIpc(
  profiles: Pick<
    DesktopProfileRuntimeManager,
    'getCurrentIdentityId' | 'getActiveProfileId' | 'getProfileGeneration' | 'openT3Session'
  >,
  mainWindow: () => BrowserWindow | null,
  options: T3ProfileIpcOptions = {},
): T3ProfileIpcController {
  let views: ReturnType<typeof createViews> | undefined;
  let requested: Layout['surface'] | undefined;
  let revision = 0;
  let loading: Promise<unknown> = Promise.resolve();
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
    const { captureOnly, transient } = input.data;
    if (captureOnly && (bounds || transient || surface !== 'chat')) return denied();
    if (transient && bounds) return denied();
    if (!bounds && transient) {
      if (requested !== surface) return ok(null);
      revision++;
      views?.hideTransient(surface);
      return ok(null);
    }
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
    const id = revision;
    const current = () => id === revision && allowed();
    let stage = 'session';
    try {
      const connection = await profiles.openT3Session(profileId);
      if (!current() || connection.signal.aborted) return denied();
      stage = 'view';
      if (!views || views.disposed || views.owner !== owner || views.connection !== connection) {
        views?.destroy();
        views = createViews(
          owner,
          connection,
          profileId,
          allowed,
          () => profiles.getCurrentIdentityId(),
          {
            performance: options.performance,
            isUnderMemoryPressure: options.isUnderMemoryPressure,
          },
        );
        loading = Promise.resolve();
      }
      const target = views;
      const display = loading.then(async (): Promise<'shown' | 'hidden' | 'failed'> => {
        if (!current() || target.disposed) return 'failed';
        const clipped = clipBounds(
          bounds,
          owner.webContents.getZoomFactor(),
          owner.getContentBounds(),
        );
        if (!clipped) {
          target.hide();
          return 'hidden';
        }
        const page = await target.prepare(surface, input.data.language, clipped);
        if (!page) return 'failed';
        return target.show(surface, clipped, current) ? 'shown' : 'failed';
      });
      loading = display.catch(() => {});
      const outcome = await display;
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
      if (!current() || target.disposed) return denied();
      if (outcome === 'failed') {
        return fail({ code: 'T3_UNAVAILABLE', message: '无法加载 AI 页面', stage });
      }
      // Additive, one-time upgrade notice: older renderers ignore the extra
      // field, newer ones show the explicit re-pairing guidance (#1984).
      const notice = target.takeOriginNotice(surface);
      const reply = ok(null) as { ok: true; data: null; notice?: T3StableViewNotice };
      if (notice) reply.notice = notice;
      return reply;
    } catch {
      return fail({ code: 'T3_UNAVAILABLE', message: '无法加载 AI 页面', stage });
    }
  });
  return {
    async canHibernate() {
      if (!views || views.disposed) return true;
      return views.canReclaimAll();
    },
    hasActiveViews() {
      return !!views && views.hasPages();
    },
  };
}
