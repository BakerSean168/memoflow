/**
 * Independent browser-session WebView runtime factory (#1690 C-a-3c-4).
 *
 * Isolates controller creation, lazy async secure-storage initialization,
 * minimal open-instance liveness tracking, pre-consumption invite diversion
 * (`divertInvite`), and teardown from shared `di-app.ts` so shared DI edits
 * stay minimal.
 *
 * Upstream-aligned boundaries:
 * - One-time invites diverted to `pair()` always start with `visible: false`
 *   so `MobileT3Workspace.vue` waits for valid bounds before showing.
 * - Diverted invites return `{ action: 'diverted', outcome }` using the
 *   explicit `browser-session` outcome variant (never fabricating OAuth scopes
 *   or `sessionExpiresAt` and never entering `exchange-pending` / OAuth).
 * - Before clearing a consumed invite from the legacy store, verifies both
 *   `isCurrent()` / `!signal.aborted` and exact invite identity equality.
 * - Does not fabricate authentication from `loadState: 'finish'`; accepts an
 *   optional `remote` adapter when a real isolated-session bridge is supplied.
 */
import type {
  MobilePairingBrowserSessionOutcome,
  MobilePairingSessionStore,
  MobileT3WebViewBounds,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import type {
  PairingInviteDiversionContext,
  PairingInviteDiversionDecision,
  PairingInviteDiversionHandler,
} from '../pairing-handshake';
import {
  createBrowserSessionStore,
  type BrowserSessionRemotePort,
  type BrowserSessionStore,
} from './browser-session';
import {
  resolveNativeT3WebViewBridge,
  type NativeT3WebViewBridge,
  type T3WebViewOpenInput,
} from './native-webview';
import {
  MobileT3WebViewSessionController,
  type WebViewLifecycleSnapshot,
} from './webview-session-controller';

export interface MobileT3WebViewRuntimeOptions {
  /** Legacy OAuth store, used only for `legacy-oauth-session` detection and consumed-invite cleanup. */
  readonly legacyStore?: MobilePairingSessionStore | null;
  /** Optional pre-built browser-session store (skips async secure-storage lookup). */
  readonly store?: BrowserSessionStore;
  /** Optional async factory for the browser-session store (defaults to `createBrowserSessionStore`). */
  readonly createStore?: () => Promise<BrowserSessionStore>;
  /** Optional pre-built native WebView bridge (defaults to `resolveNativeT3WebViewBridge()`). */
  readonly webview?: NativeT3WebViewBridge | null;
  /** Optional real remote session/revoke adapter (never faked from page load finish). */
  readonly remote?: BrowserSessionRemotePort | null;
  readonly now?: () => number;
  readonly onInvalidated?: (reason: 'disconnect' | 'revoke' | 'switch') => void;
}

export interface MobileT3WebViewRuntime {
  readonly port: MobileT3WebViewPort;
  readonly divertInvite: PairingInviteDiversionHandler;
  hasOpenInstance(): boolean;
  isContainerReady(): boolean;
  subscribeContainerReady(listener: (ready: boolean) => void): () => void;
  subscribeSnapshot(listener: (snapshot: MobileT3WebViewLifecycleSnapshot) => void): () => void;
  dispose(): void;
}

function emptySnapshot(): WebViewLifecycleSnapshot {
  return {
    state: 'unpaired',
    session: null,
    visible: false,
    canGoBack: false,
    keyboard: { visible: false, height: 0, heightPx: 0 },
    requiresRescan: false,
    error: null,
  };
}

function toBrowserSessionOutcome(
  snapshot: WebViewLifecycleSnapshot,
): MobilePairingBrowserSessionOutcome {
  return {
    status: 'browser-session',
    state: snapshot.state,
    session: snapshot.session,
    requiresRescan: snapshot.requiresRescan,
    error: snapshot.error,
  };
}

function isSameInvite(
  stored: PairingSecretRecord | null,
  invite: PairingSecretRecord & { readonly kind: 'invite' },
): boolean {
  return (
    stored !== null &&
    stored.kind === 'invite' &&
    stored.baseUrl === invite.baseUrl &&
    stored.environmentId === invite.environmentId &&
    stored.identityId === invite.identityId &&
    stored.profileId === invite.profileId &&
    stored.grantId === invite.grantId &&
    stored.credential === invite.credential &&
    stored.expiresAt === invite.expiresAt
  );
}

/**
 * Only clear the legacy invite after the controller actually processed and
 * consumed or rejected it (never when storage/native availability prevented
 * attempting pairing).
 */
function shouldClearConsumedInvite(snapshot: MobileT3WebViewLifecycleSnapshot): boolean {
  return (
    snapshot.state === 'connected' ||
    snapshot.state === 'expired' ||
    snapshot.state === 'revoked' ||
    snapshot.state === 'pending-revoke'
  );
}

/**
 * Observe `open()` / `close()` / `clearProfile()` on the native WebView bridge
 * so `hasOpenInstance()` always reflects whether a live container exists —
 * distinguishing "opened but hidden" from "recoverable persisted binding".
 */
function wrapBridgeWithOpenTracking(
  bridge: NativeT3WebViewBridge,
  setOpen: (open: boolean) => void,
): NativeT3WebViewBridge {
  return {
    async open(input: T3WebViewOpenInput) {
      try {
        const result = await bridge.open(input);
        setOpen(true);
        return result;
      } catch (error) {
        setOpen(false);
        throw error;
      }
    },
    updateBounds: (bounds) => bridge.updateBounds(bounds),
    show: () => bridge.show(),
    hide: () => bridge.hide(),
    goBack: () => bridge.goBack(),
    async close() {
      setOpen(false);
      await bridge.close();
    },
    async clearProfile(input) {
      const result = await bridge.clearProfile(input);
      if (result.cleared) setOpen(false);
      return result;
    },
    subscribe: (listener) => bridge.subscribe(listener),
  };
}

/**
 * Create a synchronous DI-ready browser-session runtime whose underlying
 * secure storage initializes asynchronously once on first use.
 */
export function createMobileT3WebViewRuntime(
  options: MobileT3WebViewRuntimeOptions = {},
): MobileT3WebViewRuntime {
  const legacyStore = options.legacyStore ?? null;
  const rawBridge =
    options.webview !== undefined ? options.webview : resolveNativeT3WebViewBridge();
  const listeners = new Set<(snapshot: MobileT3WebViewLifecycleSnapshot) => void>();
  const readyListeners = new Set<(ready: boolean) => void>();

  let disposed = false;
  let openInstance = false;
  let containerReady = false;
  let boundsProvider: (() => MobileT3WebViewBounds | null) | null = null;
  let currentSnapshot: WebViewLifecycleSnapshot = emptySnapshot();
  let controller: MobileT3WebViewSessionController | null = null;
  let controllerUnsubscribe: (() => void) | null = null;
  let initPromise: Promise<MobileT3WebViewSessionController | null> | null = null;

  const trackedBridge = rawBridge
    ? wrapBridgeWithOpenTracking(rawBridge, (next) => {
        openInstance = next;
      })
    : null;

  function emitSnapshot(next: WebViewLifecycleSnapshot): void {
    currentSnapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Keep listener errors isolated.
      }
    }
  }

  function ensureController(): Promise<MobileT3WebViewSessionController | null> {
    if (disposed) return Promise.resolve(null);
    if (controller) return Promise.resolve(controller);
    if (initPromise) return initPromise;

    initPromise = (async () => {
      let store: BrowserSessionStore;
      if (options.store) {
        store = options.store;
      } else {
        store = await (options.createStore ?? createBrowserSessionStore)();
      }
      if (disposed) return null;

      const created = new MobileT3WebViewSessionController({
        store,
        webview: trackedBridge,
        remote: options.remote ?? null,
        legacyStore,
        ...(options.now ? { now: options.now } : {}),
        ...(options.onInvalidated ? { onInvalidated: options.onInvalidated } : {}),
      });
      controller = created;
      controllerUnsubscribe = created.subscribe((next) => {
        if (disposed) return;
        if (next.state !== 'connected' && next.state !== 'pairing') {
          openInstance = false;
        }
        emitSnapshot(next);
      });
      return created;
    })().catch(() => {
      initPromise = null;
      return null;
    });
    return initPromise;
  }

  function unavailableSnapshot(): WebViewLifecycleSnapshot {
    const next: WebViewLifecycleSnapshot = {
      ...emptySnapshot(),
      error: {
        reason: 'storage-error',
        message: '无法读写本机配对状态存储，请稍后重试。',
        retryable: true,
        requiresRescan: false,
      },
    };
    emitSnapshot(next);
    return next;
  }

  async function clearMatchingInvite(context: PairingInviteDiversionContext): Promise<void> {
    if (!legacyStore || !context.isCurrent() || context.signal.aborted) return;
    let stored: PairingSecretRecord | null;
    try {
      stored = await legacyStore.load(context.scope);
    } catch {
      return;
    }
    if (!context.isCurrent() || context.signal.aborted) return;
    if (!isSameInvite(stored, context.invite)) return;
    try {
      await legacyStore.clear(context.scope);
    } catch {
      // Best-effort cleanup; the browser session state remains authoritative.
    }
  }

  const divertInvite: PairingInviteDiversionHandler = async (
    context: PairingInviteDiversionContext,
  ): Promise<PairingInviteDiversionDecision> => {
    if (disposed || context.signal.aborted || !context.isCurrent()) {
      return { action: 'diverted', outcome: { status: 'cancelled' } };
    }
    const active = await ensureController();
    if (!active) {
      return {
        action: 'diverted',
        outcome: toBrowserSessionOutcome(unavailableSnapshot()),
      };
    }
    if (disposed || context.signal.aborted || !context.isCurrent()) {
      return { action: 'diverted', outcome: { status: 'cancelled' } };
    }
    const snapshot = await active.pair({
      scope: context.scope,
      invite: {
        baseUrl: context.invite.baseUrl,
        environmentId: context.invite.environmentId,
        identityId: context.invite.identityId,
        profileId: context.invite.profileId,
        grantId: context.invite.grantId,
        credential: context.invite.credential,
        ...(context.invite.label !== undefined ? { label: context.invite.label } : {}),
        expiresAt: context.invite.expiresAt,
      },
      // Always start hidden so MobileT3Workspace shows only after valid bounds.
      visible: false,
      signal: context.signal,
      isExternalCurrent: context.isCurrent,
    });
    if (disposed || context.signal.aborted || !context.isCurrent()) {
      return { action: 'diverted', outcome: { status: 'cancelled' } };
    }
    if (shouldClearConsumedInvite(snapshot)) {
      await clearMatchingInvite(context);
    }
    return {
      action: 'diverted',
      outcome: toBrowserSessionOutcome(snapshot),
    };
  };

  function hasOpenInstance(): boolean {
    return openInstance && !disposed;
  }

  function emitContainerReady(next: boolean): void {
    if (containerReady === next) return;
    containerReady = next;
    for (const listener of [...readyListeners]) {
      try {
        listener(next);
      } catch {
        // Keep listener errors isolated.
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    openInstance = false;
    boundsProvider = null;
    emitContainerReady(false);
    controllerUnsubscribe?.();
    controllerUnsubscribe = null;
    if (controller) {
      controller.dispose();
      controller = null;
    }
    if (rawBridge) {
      void Promise.resolve(rawBridge.close()).catch(() => undefined);
    }
    listeners.clear();
    readyListeners.clear();
  }

  const port: MobileT3WebViewPort = {
    getSnapshot() {
      return controller ? controller.getSnapshot() : currentSnapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async hydrate(scope: PairingScope | null) {
      const active = await ensureController();
      if (!active) return unavailableSnapshot();
      return active.hydrate(scope);
    },
    async pair(input) {
      const active = await ensureController();
      if (!active) return unavailableSnapshot();
      return active.pair(input);
    },
    async connect(scope, openOptions) {
      const active = await ensureController();
      if (!active) return unavailableSnapshot();
      return active.connect(scope, openOptions);
    },
    async reconnect(scope, openOptions) {
      const active = await ensureController();
      if (!active) return unavailableSnapshot();
      return active.reconnect(scope, openOptions);
    },
    async retry(scope, openOptions) {
      const active = await ensureController();
      if (!active) return unavailableSnapshot();
      return active.retry(scope, openOptions);
    },
    async disconnect() {
      if (!controller) return currentSnapshot;
      return controller.disconnect();
    },
    async revoke(scope) {
      const active = await ensureController();
      if (!active) {
        return { remote: 'pending' as const, snapshot: unavailableSnapshot() };
      }
      return active.revoke(scope);
    },
    async flushPendingRevoke(scope) {
      const active = await ensureController();
      if (!active) return 'none';
      return active.flushPendingRevoke(scope);
    },
    async handleIdentitySwitch(nextScope) {
      if (!controller) {
        openInstance = false;
        const next = emptySnapshot();
        emitSnapshot(next);
        return next;
      }
      return controller.handleIdentitySwitch(nextScope);
    },
    async show() {
      // Never call show() when the native WebView container is closed.
      if (!controller || !openInstance) return;
      await controller.show();
    },
    async hide() {
      if (!controller) return;
      await controller.hide();
    },
    async updateBounds(bounds) {
      if (!controller || !openInstance) return;
      await controller.updateBounds(bounds);
    },
    async goBack() {
      if (!controller || !openInstance) return { handled: false, canGoBack: false };
      return controller.goBack();
    },
    async clearProfile(profileId) {
      const active = await ensureController();
      if (!active) {
        return {
          cleared: false,
          profileName: '',
          isolated: true,
          supported: false,
        };
      }
      return active.clearProfile(profileId);
    },
    async navigateToThread(scope, target, openOptions) {
      const active = await ensureController();
      if (!active) {
        return {
          ok: false,
          reason: 'native-unavailable',
          retryable: false,
          requiresRescan: false,
          message: '无法读写本机配对状态存储，请稍后重试。',
        };
      }
      const bounds = openOptions?.bounds ?? boundsProvider?.() ?? undefined;
      return active.navigateToThread(scope, target, {
        ...openOptions,
        ...(bounds ? { bounds } : {}),
      });
    },
    markContainerReady(ready) {
      emitContainerReady(ready && !disposed);
    },
    setContainerBoundsProvider(provider) {
      boundsProvider = provider;
    },
    hasOpenInstance,
    dispose,
  };

  return {
    port,
    divertInvite,
    hasOpenInstance,
    isContainerReady: () => containerReady && !disposed,
    subscribeContainerReady(listener) {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    },
    subscribeSnapshot(listener) {
      return port.subscribe(listener);
    },
    dispose,
  };
}
