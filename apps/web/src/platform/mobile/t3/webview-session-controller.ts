/**
 * Lifecycle controller connecting C-a-3c-1's desktop native remote pairing /
 * revocation APIs with C-a-3c-2's independent Android WebView container
 * (`MobileT3WebView`) (#1690 C-a-3c-3).
 *
 * Guarantees:
 * - explicit 6-state lifecycle for C-a-3c-4: `unpaired`, `pairing`,
 *   `connected`, `expired`, `revoked`, `pending-revoke`;
 * - legacy OAuth Bearer sessions (`memoflow.pairing.v2.*`) are never treated
 *   as browser-session bindings and surface `legacy-oauth-session` asking for
 *   native re-pairing;
 * - `pairing-pending` (without the one-time credential) is persisted BEFORE
 *   opening `/pair#token=...`; failures or restarts after that point never
 *   replay the credential and require rescanning a new QR code;
 * - `disconnect()` closes the WebView instance while keeping the isolated
 *   profile cookie and `connected` binding so `reconnect()` re-opens `<origin>/`
 *   without rescanning;
 * - `revoke()` immediately cancels in-flight work, closes the WebView, wipes
 *   ONLY the isolated `memoflow_t3_*` profile, and delegates remote revocation
 *   to C-a-3c-1. If offline/unreachable it persists `pending-revoke` and NEVER
 *   allows recovery without rescanning;
 * - identity switches bump the generation and abort in-flight work so stale
 *   async results can never write storage or mutate the new identity's state.
 */
import type {
  MobilePairingSessionStore,
  MobileT3NavigateThreadFailureReason,
  MobileT3NavigateThreadResult,
  MobileT3ThreadNavigationTarget,
  PairingBinding,
  PairingScope,
} from '@memoflow/app-vue/web-core';
import { buildT3ThreadUrl, isValidT3ApprovalIdentifier } from './notification-target';
import {
  assertPairingScope,
  beginBrowserSessionPairing,
  isLegacyOAuthSessionRecord,
  pairingScopeKey,
  type BrowserSessionBindingRecord,
  type BrowserSessionRevokedReason,
} from '../pairing-session';
import {
  buildNativeT3PairingUrl,
  deriveT3BrowserProfileId,
  deriveT3BrowserProfileName,
  isBrowserSessionExpired,
  normalizeT3BrowserOrigin,
  profileIdFromBrowserProfileName,
  resolveBrowserSessionRemoteRevoke,
  sanitizeBrowserSessionBinding,
  type BrowserSessionRemotePort,
  type BrowserSessionStore,
  type T3BrowserSessionSummary,
} from './browser-session';
import type {
  NativeT3WebViewBridge,
  T3WebViewBounds,
  T3WebViewClearProfileResult,
  T3WebViewEvent,
  T3WebViewGoBackResult,
} from './native-webview';

export type WebViewConnectionState =
  | 'unpaired'
  | 'pairing'
  | 'connected'
  | 'expired'
  | 'revoked'
  | 'pending-revoke';

export type WebViewLifecycleErrorReason =
  | 'invite-expired'
  | 'session-expired'
  | 'invite-invalid'
  | 'invite-already-consumed'
  | 'pairing-cancelled'
  | 'identity-switched'
  | 'origin-mismatch'
  | 'network-unreachable'
  | 'native-unavailable'
  | 'storage-error'
  | 'profile-clear-failed'
  | 'session-revoked'
  | 'revoke-pending'
  | 'webview-load-failed'
  | 'legacy-oauth-session'
  | 'pairing-rejected';

export const WEBVIEW_LIFECYCLE_ERROR_MESSAGES: Readonly<
  Record<WebViewLifecycleErrorReason, string>
> = Object.freeze({
  'invite-expired': '配对二维码已过期，请在桌面端重新生成后扫码配对。',
  'session-expired': '浏览器会话已过期，无法自动恢复，请重新扫码配对。',
  'invite-invalid': '配对信息无效或地址不合法，请检查后重新扫码。',
  'invite-already-consumed':
    '一次性配对凭证可能已被使用或配对未完成，无法重试旧凭证，请重新扫码配对。',
  'pairing-cancelled': '已取消本次配对。',
  'identity-switched': '账号已切换，已取消上一个账号的配对或连接操作。',
  'origin-mismatch': '目标页面与已配对的桌面端地址不一致，已拒绝打开。',
  'network-unreachable': '暂时无法连接到桌面端 T3 服务，请确认设备处于同一网络后重试。',
  'native-unavailable': '当前环境不支持独立 T3 WebView 容器。',
  'storage-error': '无法读写本机配对状态存储，请稍后重试。',
  'profile-clear-failed': '清除本机独立 WebView 会话数据失败，已阻止继续恢复，请重试撤销。',
  'session-revoked': '此连接已被撤销，无法自动恢复，请重新扫码配对。',
  'revoke-pending': '已清除本机连接，桌面端会话将在重新连接后撤销；重新使用需重新扫码。',
  'webview-load-failed': '加载桌面端 T3 页面失败，请确认服务可达后重试或重新扫码。',
  'legacy-oauth-session':
    '检测到旧版 OAuth 配对会话，它与新的浏览器直连会话相互独立，请重新扫码完成原生浏览器配对。',
  'pairing-rejected': '桌面端拒绝了本次浏览器配对请求，请重新扫码配对。',
});

export interface WebViewKeyboardState {
  readonly visible: boolean;
  readonly height: number;
  readonly heightPx: number;
}

export interface WebViewLifecycleError {
  readonly reason: WebViewLifecycleErrorReason;
  readonly message: string;
  readonly retryable: boolean;
  readonly requiresRescan: boolean;
  readonly errorCode?: number;
}

export interface WebViewLifecycleSnapshot {
  readonly state: WebViewConnectionState;
  readonly session: T3BrowserSessionSummary | null;
  readonly visible: boolean;
  readonly canGoBack: boolean;
  readonly keyboard: WebViewKeyboardState;
  readonly requiresRescan: boolean;
  readonly error: WebViewLifecycleError | null;
}

export interface WebViewPairInvite {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

export interface WebViewPairInput {
  readonly scope: PairingScope;
  readonly invite: WebViewPairInvite;
  readonly bounds?: T3WebViewBounds;
  readonly visible?: boolean;
  readonly signal?: AbortSignal;
  readonly isExternalCurrent?: () => boolean;
}

export interface WebViewOpenOptions {
  readonly bounds?: T3WebViewBounds;
  readonly visible?: boolean;
}

export interface WebViewRevokeOutcome {
  readonly remote: 'revoked' | 'pending' | 'not-needed';
  readonly snapshot: WebViewLifecycleSnapshot;
}

export type WebViewFlushPendingOutcome = 'cleared' | 'pending' | 'none';

export interface MobileT3WebViewSessionControllerOptions {
  readonly store: BrowserSessionStore;
  readonly webview: NativeT3WebViewBridge | null;
  readonly remote?: BrowserSessionRemotePort | null;
  /** Optional legacy OAuth store, read ONLY to distinguish old OAuth sessions. */
  readonly legacyStore?: Pick<MobilePairingSessionStore, 'load'> | null;
  readonly now?: () => number;
  readonly onInvalidated?: (reason: 'disconnect' | 'revoke' | 'switch') => void;
}

const EMPTY_KEYBOARD: WebViewKeyboardState = Object.freeze({
  visible: false,
  height: 0,
  heightPx: 0,
});

function makeError(
  reason: WebViewLifecycleErrorReason,
  options: {
    readonly retryable: boolean;
    readonly requiresRescan: boolean;
    readonly errorCode?: number;
  },
): WebViewLifecycleError {
  return {
    reason,
    message: WEBVIEW_LIFECYCLE_ERROR_MESSAGES[reason],
    retryable: options.retryable,
    requiresRescan: options.requiresRescan,
    ...(options.errorCode !== undefined ? { errorCode: options.errorCode } : {}),
  };
}

function initialSnapshot(): WebViewLifecycleSnapshot {
  return {
    state: 'unpaired',
    session: null,
    visible: false,
    canGoBack: false,
    keyboard: EMPTY_KEYBOARD,
    requiresRescan: false,
    error: null,
  };
}

function revokedErrorReason(reason: BrowserSessionRevokedReason): WebViewLifecycleErrorReason {
  switch (reason) {
    case 'invite-consumed':
      return 'invite-already-consumed';
    case 'pairing-rejected':
      return 'pairing-rejected';
    case 'user-revoked':
    case 'desktop-revoked':
      return 'session-revoked';
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidInviteBinding(invite: WebViewPairInvite): string | null {
  const origin = normalizeT3BrowserOrigin(invite.baseUrl);
  if (!origin) return null;
  for (const field of [
    invite.environmentId,
    invite.identityId,
    invite.profileId,
    invite.grantId,
    invite.credential,
    invite.expiresAt,
  ]) {
    if (!isNonEmptyString(field)) return null;
  }
  return origin;
}

function toBinding(record: PairingBinding): PairingBinding {
  return {
    baseUrl: record.baseUrl,
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
  };
}

interface PendingLoadWaiter {
  readonly origin: string;
  readonly generation: number;
  readonly scopeKey: string;
  readonly resolve: (result: LoadSettlement) => void;
}

type LoadSettlement =
  | { readonly ok: true; readonly canGoBack: boolean }
  | {
      readonly ok: false;
      readonly reason: 'load-failed' | 'origin-mismatch' | 'aborted';
      readonly errorCode?: number;
    };

/**
 * Stateful lifecycle controller for the independent Android T3 WebView
 * container (structurally implements `MobileT3WebViewPort`).
 */
export class MobileT3WebViewSessionController {
  private readonly store: BrowserSessionStore;
  private readonly webview: NativeT3WebViewBridge | null;
  private readonly remote: BrowserSessionRemotePort | null;
  private readonly legacyStore: Pick<MobilePairingSessionStore, 'load'> | null;
  private readonly now: () => number;
  private readonly onInvalidated: ((reason: 'disconnect' | 'revoke' | 'switch') => void) | null;
  private readonly listeners = new Set<(snapshot: WebViewLifecycleSnapshot) => void>();

  private snapshot: WebViewLifecycleSnapshot = initialSnapshot();
  private generation = 0;
  private activeScopeKey: string | null = null;
  private activeController: AbortController | null = null;
  private activeLoadWaiter: PendingLoadWaiter | null = null;
  private lastLoadedUrl: string | null = null;
  private unsubscribeWebView: (() => void) | null = null;
  private disposed = false;

  constructor(options: MobileT3WebViewSessionControllerOptions) {
    this.store = options.store;
    this.webview = options.webview;
    this.remote = options.remote ?? null;
    this.legacyStore = options.legacyStore ?? null;
    this.now = options.now ?? Date.now;
    this.onInvalidated = options.onInvalidated ?? null;
    this.attachWebViewListener();
  }

  getSnapshot(): WebViewLifecycleSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: WebViewLifecycleSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async hydrate(scope: PairingScope | null): Promise<WebViewLifecycleSnapshot> {
    if (!scope) {
      return this.handleIdentitySwitch(null);
    }
    let valid: PairingScope;
    try {
      valid = assertPairingScope(scope);
    } catch {
      return this.handleIdentitySwitch(null);
    }
    const key = pairingScopeKey(valid);
    if (this.activeScopeKey !== null && this.activeScopeKey !== key) {
      if (!(await this.closeForSwitch())) return this.snapshot;
    }
    this.activeScopeKey = key;
    const generation = ++this.generation;

    let record: BrowserSessionBindingRecord | null;
    try {
      record = await this.store.load(valid);
    } catch {
      if (!this.isCurrent(generation, key)) return this.snapshot;
      return this.setSnapshot({
        ...initialSnapshot(),
        error: makeError('storage-error', { retryable: true, requiresRescan: false }),
      });
    }
    if (!this.isCurrent(generation, key)) return this.snapshot;

    if (!record) {
      const legacyError = await this.detectLegacyOAuthError(valid, generation, key);
      if (!this.isCurrent(generation, key)) return this.snapshot;
      return this.setSnapshot({
        ...initialSnapshot(),
        requiresRescan: legacyError !== null,
        error: legacyError,
      });
    }

    return this.projectRecord(valid, generation, key, record);
  }

  async pair(input: WebViewPairInput): Promise<WebViewLifecycleSnapshot> {
    let valid: PairingScope;
    try {
      valid = assertPairingScope(input.scope);
    } catch {
      return this.setSnapshot({
        ...initialSnapshot(),
        error: makeError('invite-invalid', { retryable: false, requiresRescan: true }),
      });
    }
    const key = pairingScopeKey(valid);
    if (this.activeScopeKey !== null && this.activeScopeKey !== key) {
      if (!(await this.closeForSwitch())) return this.snapshot;
    }
    this.activeScopeKey = key;
    this.cancelActiveInPlace();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.activeController = controller;

    const cleanupExternalAbort = this.linkExternalAbort(input.signal, controller);
    const isGuardCurrent = () =>
      this.isCurrent(generation, key) &&
      !controller.signal.aborted &&
      !input.signal?.aborted &&
      input.isExternalCurrent?.() !== false;

    try {
      const origin = isValidInviteBinding(input.invite);
      if (!origin) {
        if (!isGuardCurrent()) return this.snapshot;
        return this.setSnapshot({
          ...initialSnapshot(),
          requiresRescan: true,
          error: makeError('invite-invalid', { retryable: false, requiresRescan: true }),
        });
      }

      const binding = toBinding({ ...input.invite, baseUrl: origin });
      const expiresAtMillis = Date.parse(input.invite.expiresAt);
      if (!Number.isFinite(expiresAtMillis) || expiresAtMillis <= this.now()) {
        if (!isGuardCurrent()) return this.snapshot;
        const expiredRecord: BrowserSessionBindingRecord = {
          version: 1,
          mode: 'browser-session',
          kind: 'expired',
          ...binding,
          reason: 'invite-expired',
          expiredAt: new Date(this.now()).toISOString(),
        };
        await this.replaceIfCurrent(valid, generation, key, expiredRecord, isGuardCurrent);
        if (!isGuardCurrent()) return this.snapshot;
        return this.setSnapshot({
          state: 'expired',
          session: sanitizeBrowserSessionBinding(expiredRecord, this.now()),
          visible: false,
          canGoBack: false,
          keyboard: this.snapshot.keyboard,
          requiresRescan: true,
          error: makeError('invite-expired', { retryable: false, requiresRescan: true }),
        });
      }

      if (!this.webview) {
        if (!isGuardCurrent()) return this.snapshot;
        return this.setSnapshot({
          ...initialSnapshot(),
          error: makeError('native-unavailable', { retryable: false, requiresRescan: false }),
        });
      }

      const existing = await this.store.load(valid).catch(() => null);
      if (!isGuardCurrent()) return this.snapshot;
      if (existing?.kind === 'pending-revoke') {
        await this.tryFlushPendingRecord(valid, existing, controller.signal);
        if (!isGuardCurrent()) return this.snapshot;
      }

      const profileId = deriveT3BrowserProfileId(valid, binding);
      const profileName = deriveT3BrowserProfileName(profileId);
      const existingProfileId = profileIdFromBrowserProfileName(existing?.profileName);

      // Clear any previous isolated cookie partition for this scope before
      // opening a brand-new pairing grant so old sessions can never linger.
      if (existing) {
        try {
          await this.webview.clearProfile({ profileId: existingProfileId ?? profileId });
        } catch {
          // Best effort when pairing a fresh grant after a terminal state.
        }
        if (!isGuardCurrent()) return this.snapshot;
      }

      // Persist `pairing-pending` (NO credential) BEFORE opening `/pair#token=`.
      // If storage fails we abort before consuming the one-time invite.
      const pendingRecord = beginBrowserSessionPairing(
        { ...binding, profileName },
        new Date(this.now()).toISOString(),
      );
      try {
        await this.store.replace(valid, pendingRecord);
      } catch {
        if (!isGuardCurrent()) return this.snapshot;
        return this.setSnapshot({
          ...initialSnapshot(),
          error: makeError('storage-error', { retryable: true, requiresRescan: false }),
        });
      }
      if (!isGuardCurrent()) return this.snapshot;

      const pairingUrl = buildNativeT3PairingUrl(origin, input.invite.credential);
      this.setSnapshot({
        state: 'pairing',
        session: sanitizeBrowserSessionBinding(pendingRecord, this.now()),
        visible: input.visible ?? true,
        canGoBack: false,
        keyboard: this.snapshot.keyboard,
        requiresRescan: false,
        error: null,
      });

      const loadPromise = this.waitForLoad(origin, generation, key, controller.signal);
      let openResult;
      try {
        openResult = await this.webview.open({
          url: pairingUrl,
          origin,
          profileId,
          ...(input.bounds ? { bounds: input.bounds } : {}),
          ...(input.visible !== undefined ? { visible: input.visible } : {}),
        });
      } catch {
        this.cancelLoadWaiter();
        if (!isGuardCurrent()) {
          await this.closeWebViewBestEffort();
          return this.snapshot;
        }
        await this.closeWebViewBestEffort();
        return this.markPairingConsumed(
          valid,
          generation,
          key,
          binding,
          profileName,
          'invite-already-consumed',
        );
      }

      const settled = await loadPromise;
      if (!isGuardCurrent()) {
        await this.closeWebViewBestEffort();
        return this.snapshot;
      }
      if (!settled.ok) {
        await this.closeWebViewBestEffort();
        if (settled.reason === 'origin-mismatch') {
          return this.markPairingConsumed(
            valid,
            generation,
            key,
            binding,
            profileName,
            'origin-mismatch',
            'pairing-rejected',
          );
        }
        if (settled.reason === 'aborted') {
          return this.snapshot;
        }
        return this.markPairingConsumed(
          valid,
          generation,
          key,
          binding,
          profileName,
          'invite-already-consumed',
          'invite-consumed',
          settled.errorCode,
        );
      }

      // Optional remote verification via C-a-3c-1 / T3 Server session route.
      let sessionId: string | undefined;
      let expiresAt: string | undefined;
      let authPolicy: string | undefined;
      if (typeof this.remote?.checkSession === 'function') {
        const check = await this.remote
          .checkSession({ baseUrl: origin, signal: controller.signal })
          .catch(() => ({ status: 'unreachable' as const }));
        if (!isGuardCurrent()) {
          await this.closeWebViewBestEffort();
          return this.snapshot;
        }
        if (check.status === 'unauthenticated') {
          await this.closeWebViewBestEffort();
          await this.clearProfileBestEffort(profileId);
          if (check.reason === 'expired') {
            const expiredRecord: BrowserSessionBindingRecord = {
              version: 1,
              mode: 'browser-session',
              kind: 'expired',
              ...binding,
              reason: 'session-expired',
              expiredAt: new Date(this.now()).toISOString(),
              profileName,
            };
            await this.replaceIfCurrent(valid, generation, key, expiredRecord, isGuardCurrent);
            return this.setSnapshot({
              state: 'expired',
              session: sanitizeBrowserSessionBinding(expiredRecord, this.now()),
              visible: false,
              canGoBack: false,
              keyboard: this.snapshot.keyboard,
              requiresRescan: true,
              error: makeError('session-expired', { retryable: false, requiresRescan: true }),
            });
          }
          return this.markPairingConsumed(
            valid,
            generation,
            key,
            binding,
            profileName,
            'pairing-rejected',
            'pairing-rejected',
          );
        }
        if (check.status === 'authenticated') {
          sessionId = check.sessionId;
          expiresAt = check.expiresAt;
          authPolicy = check.authPolicy;
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const connectedRecord: BrowserSessionBindingRecord = {
        version: 1,
        mode: 'browser-session',
        kind: 'connected',
        ...binding,
        profileName: openResult.profileName || profileName,
        pairedAt: nowIso,
        lastConnectedAt: nowIso,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(authPolicy !== undefined ? { authPolicy } : {}),
      };
      try {
        await this.store.replace(valid, connectedRecord);
      } catch {
        if (!isGuardCurrent()) {
          await this.closeWebViewBestEffort();
          return this.snapshot;
        }
        return this.setSnapshot({
          state: 'connected',
          session: sanitizeBrowserSessionBinding(connectedRecord, this.now()),
          visible: openResult.visible,
          canGoBack: settled.canGoBack,
          keyboard: this.snapshot.keyboard,
          requiresRescan: false,
          error: makeError('storage-error', { retryable: true, requiresRescan: false }),
        });
      }
      if (!isGuardCurrent()) {
        await this.closeWebViewBestEffort();
        return this.snapshot;
      }
      return this.setSnapshot({
        state: 'connected',
        session: sanitizeBrowserSessionBinding(connectedRecord, this.now()),
        visible: openResult.visible,
        canGoBack: settled.canGoBack,
        keyboard: this.snapshot.keyboard,
        requiresRescan: false,
        error: null,
      });
    } finally {
      cleanupExternalAbort();
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  async connect(
    scope: PairingScope,
    options?: WebViewOpenOptions,
  ): Promise<WebViewLifecycleSnapshot> {
    return this.reconnect(scope, options);
  }

  async retry(
    scope: PairingScope,
    options?: WebViewOpenOptions,
  ): Promise<WebViewLifecycleSnapshot> {
    return this.reconnect(scope, options);
  }

  async reconnect(
    scope: PairingScope,
    options?: WebViewOpenOptions,
  ): Promise<WebViewLifecycleSnapshot> {
    let valid: PairingScope;
    try {
      valid = assertPairingScope(scope);
    } catch {
      return this.setSnapshot({
        ...initialSnapshot(),
        error: makeError('invite-invalid', { retryable: false, requiresRescan: true }),
      });
    }
    const key = pairingScopeKey(valid);
    if (this.activeScopeKey !== null && this.activeScopeKey !== key) {
      if (!(await this.closeForSwitch())) return this.snapshot;
    }
    this.activeScopeKey = key;
    this.cancelActiveInPlace();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.activeController = controller;

    try {
      let record: BrowserSessionBindingRecord | null;
      try {
        record = await this.store.load(valid);
      } catch {
        if (!this.isCurrent(generation, key)) return this.snapshot;
        return this.setSnapshot({
          ...this.snapshot,
          visible: false,
          error: makeError('storage-error', { retryable: true, requiresRescan: false }),
        });
      }
      if (!this.isCurrent(generation, key)) return this.snapshot;

      if (!record) {
        const legacyError = await this.detectLegacyOAuthError(valid, generation, key);
        if (!this.isCurrent(generation, key)) return this.snapshot;
        return this.setSnapshot({
          ...initialSnapshot(),
          requiresRescan: legacyError !== null,
          error: legacyError,
        });
      }

      // Non-recoverable states: NEVER open the WebView or replay an invite.
      if (record.kind !== 'connected') {
        return this.projectRecord(valid, generation, key, record);
      }
      if (isBrowserSessionExpired(record, this.now())) {
        return this.expireConnectedRecord(valid, generation, key, record);
      }

      const origin = normalizeT3BrowserOrigin(record.baseUrl);
      if (!origin) {
        return this.revokeConnectedRecord(valid, generation, key, record, 'pairing-rejected');
      }

      const profileId =
        profileIdFromBrowserProfileName(record.profileName) ??
        deriveT3BrowserProfileId(valid, record);

      if (typeof this.remote?.checkSession === 'function') {
        const check = await this.remote
          .checkSession({
            baseUrl: origin,
            ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
            signal: controller.signal,
          })
          .catch(() => ({ status: 'unreachable' as const }));
        if (!this.isCurrent(generation, key) || controller.signal.aborted) return this.snapshot;
        if (check.status === 'unauthenticated') {
          if (check.reason === 'expired') {
            return this.expireConnectedRecord(valid, generation, key, record);
          }
          return this.revokeConnectedRecord(valid, generation, key, record, 'desktop-revoked');
        }
        if (check.status === 'unreachable') {
          return this.setSnapshot({
            state: 'connected',
            session: sanitizeBrowserSessionBinding(record, this.now()),
            visible: false,
            canGoBack: false,
            keyboard: this.snapshot.keyboard,
            requiresRescan: false,
            error: makeError('network-unreachable', { retryable: true, requiresRescan: false }),
          });
        }
        record = {
          ...record,
          lastConnectedAt: new Date(this.now()).toISOString(),
          ...(check.sessionId !== undefined ? { sessionId: check.sessionId } : {}),
          ...(check.expiresAt !== undefined ? { expiresAt: check.expiresAt } : {}),
          ...(check.authPolicy !== undefined ? { authPolicy: check.authPolicy } : {}),
        };
        await this.replaceIfCurrent(valid, generation, key, record, () =>
          this.isCurrent(generation, key),
        );
      }

      if (!this.webview) {
        if (!this.isCurrent(generation, key)) return this.snapshot;
        return this.setSnapshot({
          state: 'connected',
          session: sanitizeBrowserSessionBinding(record, this.now()),
          visible: false,
          canGoBack: false,
          keyboard: this.snapshot.keyboard,
          requiresRescan: false,
          error: makeError('native-unavailable', { retryable: false, requiresRescan: false }),
        });
      }

      // Re-open the paired origin root directly (no `#token=`); authentication
      // comes strictly from the isolated profile's existing browser cookie.
      const loadPromise = this.waitForLoad(origin, generation, key, controller.signal);
      let openResult;
      try {
        openResult = await this.webview.open({
          url: `${origin}/`,
          origin,
          profileId,
          ...(options?.bounds ? { bounds: options.bounds } : {}),
          ...(options?.visible !== undefined ? { visible: options.visible } : {}),
        });
      } catch {
        this.cancelLoadWaiter();
        if (!this.isCurrent(generation, key)) return this.snapshot;
        return this.setSnapshot({
          state: 'connected',
          session: sanitizeBrowserSessionBinding(record, this.now()),
          visible: false,
          canGoBack: false,
          keyboard: this.snapshot.keyboard,
          requiresRescan: false,
          error: makeError('webview-load-failed', { retryable: true, requiresRescan: false }),
        });
      }

      const settled = await loadPromise;
      if (!this.isCurrent(generation, key) || controller.signal.aborted) {
        await this.closeWebViewBestEffort();
        return this.snapshot;
      }
      if (!settled.ok) {
        if (settled.reason === 'aborted') return this.snapshot;
        const reason: WebViewLifecycleErrorReason =
          settled.reason === 'origin-mismatch' ? 'origin-mismatch' : 'webview-load-failed';
        return this.setSnapshot({
          state: 'connected',
          session: sanitizeBrowserSessionBinding(record, this.now()),
          visible: false,
          canGoBack: false,
          keyboard: this.snapshot.keyboard,
          requiresRescan: false,
          error: makeError(reason, {
            retryable: settled.reason !== 'origin-mismatch',
            requiresRescan: settled.reason === 'origin-mismatch',
            ...(settled.errorCode !== undefined ? { errorCode: settled.errorCode } : {}),
          }),
        });
      }

      this.lastLoadedUrl = `${origin}/`;
      return this.setSnapshot({
        state: 'connected',
        session: sanitizeBrowserSessionBinding(record, this.now()),
        visible: openResult.visible,
        canGoBack: settled.canGoBack,
        keyboard: this.snapshot.keyboard,
        requiresRescan: false,
        error: null,
      });
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  /**
   * Navigate the isolated T3 WebView instance to the frozen upstream thread
   * route `/{environmentId}/{threadId}` under the active paired binding
   * (#1690 C-a-3c-5). Reuses the live container when origin & profile match,
   * and skips waiting on `loadState` when the exact URL is already loaded.
   */
  async navigateToThread(
    scope: PairingScope,
    target: MobileT3ThreadNavigationTarget,
    options?: WebViewOpenOptions,
  ): Promise<MobileT3NavigateThreadResult> {
    const fail = (
      reason: MobileT3NavigateThreadFailureReason,
      message: string,
      opts: { readonly retryable?: boolean; readonly requiresRescan?: boolean } = {},
    ): MobileT3NavigateThreadResult => ({
      ok: false,
      reason,
      retryable: opts.retryable ?? false,
      requiresRescan: opts.requiresRescan ?? false,
      message,
    });

    let valid: PairingScope;
    try {
      valid = assertPairingScope(scope);
    } catch {
      return fail('invalid-target', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['invite-invalid']);
    }
    if (
      !isValidT3ApprovalIdentifier(target.environmentId) ||
      !isValidT3ApprovalIdentifier(target.threadId) ||
      (target.requestId !== undefined && !isValidT3ApprovalIdentifier(target.requestId)) ||
      (target.grantId !== undefined && !isValidT3ApprovalIdentifier(target.grantId))
    ) {
      return fail('invalid-target', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['invite-invalid']);
    }

    const key = pairingScopeKey(valid);
    if (this.activeScopeKey !== null && this.activeScopeKey !== key) {
      return fail('identity-switched', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['identity-switched']);
    }
    this.activeScopeKey = key;
    this.cancelActiveInPlace();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.activeController = controller;

    try {
      let record: BrowserSessionBindingRecord | null;
      try {
        record = await this.store.load(valid);
      } catch {
        if (!this.isCurrent(generation, key)) {
          return fail('identity-switched', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['identity-switched']);
        }
        return fail('network-unreachable', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['storage-error'], {
          retryable: true,
        });
      }
      if (!this.isCurrent(generation, key) || controller.signal.aborted) {
        return fail('cancelled', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['pairing-cancelled']);
      }
      if (!record) {
        return fail('unpaired', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['session-revoked'], {
          requiresRescan: true,
        });
      }
      if (record.kind !== 'connected' || isBrowserSessionExpired(record, this.now())) {
        return fail('session-unrecoverable', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['session-expired'], {
          requiresRescan: true,
        });
      }
      if (
        record.environmentId !== target.environmentId ||
        (target.grantId !== undefined && record.grantId !== target.grantId)
      ) {
        return fail('binding-mismatch', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['origin-mismatch']);
      }
      const origin = normalizeT3BrowserOrigin(record.baseUrl);
      const targetUrl = origin ? buildT3ThreadUrl(origin, target) : null;
      if (!origin || !targetUrl) {
        return fail('origin-mismatch', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['origin-mismatch']);
      }
      if (!this.webview) {
        return fail('native-unavailable', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['native-unavailable']);
      }

      const profileId =
        profileIdFromBrowserProfileName(record.profileName) ??
        deriveT3BrowserProfileId(valid, record);
      const loadPromise = this.waitForLoad(origin, generation, key, controller.signal);
      let openResult;
      try {
        openResult = await this.webview.open({
          url: targetUrl,
          origin,
          profileId,
          ...(options?.bounds ? { bounds: options.bounds } : {}),
          ...(options?.visible !== undefined ? { visible: options.visible } : {}),
        });
      } catch {
        this.cancelLoadWaiter();
        if (!this.isCurrent(generation, key)) {
          return fail('identity-switched', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['identity-switched']);
        }
        return fail(
          'webview-load-failed',
          WEBVIEW_LIFECYCLE_ERROR_MESSAGES['webview-load-failed'],
          {
            retryable: true,
          },
        );
      }

      if (!this.isCurrent(generation, key) || controller.signal.aborted) {
        this.cancelLoadWaiter();
        return fail('cancelled', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['pairing-cancelled']);
      }

      // MobileT3WebViewController.open() skips loadUrl() when the exact same URL
      // is already loaded in the reused container, so no loadState event fires.
      if (openResult.reused && this.lastLoadedUrl === targetUrl) {
        this.cancelLoadWaiter();
        this.setSnapshot({
          state: 'connected',
          session: sanitizeBrowserSessionBinding(record, this.now()),
          visible: openResult.visible,
          canGoBack: openResult.canGoBack,
          keyboard: this.snapshot.keyboard,
          requiresRescan: false,
          error: null,
        });
        return { ok: true, url: targetUrl, reused: true, canGoBack: openResult.canGoBack };
      }

      const settled = await loadPromise;
      if (!this.isCurrent(generation, key) || controller.signal.aborted) {
        return fail('cancelled', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['pairing-cancelled']);
      }
      if (!settled.ok) {
        if (settled.reason === 'aborted') {
          return fail('cancelled', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['pairing-cancelled']);
        }
        if (settled.reason === 'origin-mismatch') {
          return fail('origin-mismatch', WEBVIEW_LIFECYCLE_ERROR_MESSAGES['origin-mismatch'], {
            requiresRescan: true,
          });
        }
        return fail(
          'webview-load-failed',
          WEBVIEW_LIFECYCLE_ERROR_MESSAGES['webview-load-failed'],
          {
            retryable: true,
          },
        );
      }

      this.lastLoadedUrl = targetUrl;
      this.setSnapshot({
        state: 'connected',
        session: sanitizeBrowserSessionBinding(record, this.now()),
        visible: openResult.visible,
        canGoBack: settled.canGoBack,
        keyboard: this.snapshot.keyboard,
        requiresRescan: false,
        error: null,
      });
      return {
        ok: true,
        url: targetUrl,
        reused: openResult.reused,
        canGoBack: settled.canGoBack,
      };
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  /**
   * Temporarily close the WebView container without clearing its isolated
   * profile cookie or revoking the desktop browser session. If called during
   * an uncompleted pairing attempt, the already-dropped one-time invite is
   * marked non-recoverable so it can never be replayed.
   */
  async disconnect(): Promise<WebViewLifecycleSnapshot> {
    const wasPairing = this.snapshot.state === 'pairing';
    const currentSession = this.snapshot.session;
    this.cancelActive('disconnect');
    await this.closeWebViewBestEffort();

    if (wasPairing) {
      return this.setSnapshot({
        state: 'revoked',
        session: currentSession ? { ...currentSession, canRecover: false } : null,
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError('invite-already-consumed', {
          retryable: false,
          requiresRescan: true,
        }),
      });
    }
    return this.setSnapshot({
      ...this.snapshot,
      visible: false,
      canGoBack: false,
      keyboard: EMPTY_KEYBOARD,
    });
  }

  /**
   * Permanently revoke the browser session for `scope`: cancel in-flight work,
   * close the WebView, wipe ONLY its isolated `memoflow_t3_*` profile, and
   * invoke C-a-3c-1 remote revocation. If offline/failed, persists
   * `pending-revoke` and prevents recovery without rescanning.
   */
  async revoke(scope: PairingScope): Promise<WebViewRevokeOutcome> {
    const valid = assertPairingScope(scope);
    const key = pairingScopeKey(valid);
    const affectedActiveScope = this.activeScopeKey === key || this.activeScopeKey === null;
    if (affectedActiveScope) {
      this.cancelActive('revoke');
      await this.closeWebViewBestEffort();
    }
    const revokeGeneration = this.generation;
    const canPublishSnapshot = () =>
      !this.disposed &&
      this.generation === revokeGeneration &&
      (this.activeScopeKey === key || this.activeScopeKey === null);

    const record = await this.store.load(valid).catch(() => null);
    const binding = record ? toBinding(record) : null;
    const profileName = record?.profileName;
    const profileId =
      profileIdFromBrowserProfileName(profileName) ??
      deriveT3BrowserProfileId(valid, record ?? undefined);
    const sessionId =
      record && (record.kind === 'connected' || record.kind === 'pending-revoke')
        ? record.sessionId
        : undefined;

    const nowIso = new Date(this.now()).toISOString();
    // Attempt remote revocation BEFORE wiping the isolated WebView profile so
    // any cookie-backed remote revoke adapter can still authenticate against
    // the desktop T3 Server. Always clear the local profile afterward.
    const remote = record
      ? await resolveBrowserSessionRemoteRevoke(this.remote, {
          baseUrl: record.baseUrl,
          grantId: record.grantId,
          ...(sessionId !== undefined ? { sessionId } : {}),
        })
      : 'not-needed';

    let profileCleared = true;
    if (this.webview) {
      try {
        const result = await this.webview.clearProfile({ profileId });
        if (result.supported && !result.cleared) {
          profileCleared = false;
        }
      } catch {
        profileCleared = false;
      }
    }

    if (!profileCleared && binding) {
      const pendingRecord: BrowserSessionBindingRecord = {
        version: 1,
        mode: 'browser-session',
        kind: 'pending-revoke',
        ...binding,
        requestedAt: nowIso,
        ...(profileName !== undefined ? { profileName } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      await this.store.replace(valid, pendingRecord).catch(() => undefined);
      const snapshot: WebViewLifecycleSnapshot = {
        state: 'pending-revoke',
        session: sanitizeBrowserSessionBinding(pendingRecord, this.now()),
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError('profile-clear-failed', { retryable: true, requiresRescan: true }),
      };
      if (canPublishSnapshot()) {
        this.setSnapshot(snapshot);
      }
      return { remote: 'pending', snapshot };
    }

    if (!record) {
      const snapshot: WebViewLifecycleSnapshot = {
        state: 'revoked',
        session: null,
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError('session-revoked', { retryable: false, requiresRescan: true }),
      };
      if (canPublishSnapshot()) {
        this.setSnapshot(snapshot);
      }
      return { remote: 'not-needed', snapshot };
    }

    if (remote === 'pending') {
      const pendingRecord: BrowserSessionBindingRecord = {
        version: 1,
        mode: 'browser-session',
        kind: 'pending-revoke',
        ...toBinding(record),
        requestedAt: nowIso,
        ...(profileName !== undefined ? { profileName } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      await this.store.replace(valid, pendingRecord).catch(() => undefined);
      const snapshot: WebViewLifecycleSnapshot = {
        state: 'pending-revoke',
        session: sanitizeBrowserSessionBinding(pendingRecord, this.now()),
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError('revoke-pending', { retryable: true, requiresRescan: true }),
      };
      if (canPublishSnapshot()) {
        this.setSnapshot(snapshot);
      }
      return { remote: 'pending', snapshot };
    }

    const revokedRecord: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'revoked',
      ...toBinding(record),
      reason: 'user-revoked',
      revokedAt: nowIso,
      ...(profileName !== undefined ? { profileName } : {}),
    };
    await this.store.replace(valid, revokedRecord).catch(() => undefined);
    const snapshot: WebViewLifecycleSnapshot = {
      state: 'revoked',
      session: sanitizeBrowserSessionBinding(revokedRecord, this.now()),
      visible: false,
      canGoBack: false,
      keyboard: EMPTY_KEYBOARD,
      requiresRescan: true,
      error: makeError('session-revoked', { retryable: false, requiresRescan: true }),
    };
    if (canPublishSnapshot()) {
      this.setSnapshot(snapshot);
    }
    return { remote, snapshot };
  }

  /**
   * Retry a persisted `pending-revoke` task once the desktop is reachable.
   * Transitions to `revoked` (never back to `connected`) on confirmation.
   */
  async flushPendingRevoke(scope: PairingScope): Promise<WebViewFlushPendingOutcome> {
    const valid = assertPairingScope(scope);
    const key = pairingScopeKey(valid);
    const record = await this.store.load(valid).catch(() => null);
    if (!record || record.kind !== 'pending-revoke') return 'none';

    const outcome = await this.tryFlushPendingRecord(valid, record);
    if (outcome === 'cleared' && this.activeScopeKey === key) {
      const updated = await this.store.load(valid).catch(() => null);
      if (updated && updated.kind === 'revoked') {
        this.setSnapshot({
          state: 'revoked',
          session: sanitizeBrowserSessionBinding(updated, this.now()),
          visible: false,
          canGoBack: false,
          keyboard: EMPTY_KEYBOARD,
          requiresRescan: true,
          error: makeError('session-revoked', { retryable: false, requiresRescan: true }),
        });
      }
    }
    return outcome;
  }

  private async closeForSwitch(): Promise<boolean> {
    this.cancelActive('switch');
    const generation = this.generation;
    this.activeScopeKey = null;
    await this.closeWebViewBestEffort();
    return !this.disposed && generation === this.generation;
  }

  async handleIdentitySwitch(nextScope: PairingScope | null): Promise<WebViewLifecycleSnapshot> {
    if (!(await this.closeForSwitch())) return this.snapshot;
    if (!nextScope) {
      return this.setSnapshot(initialSnapshot());
    }
    return this.hydrate(nextScope);
  }

  async show(): Promise<void> {
    if (!this.webview || this.snapshot.state !== 'connected') return;
    const generation = this.generation;
    const result = await this.webview.show();
    if (!this.disposed && generation === this.generation)
      this.setSnapshot({ ...this.snapshot, visible: result.visible });
  }

  async hide(): Promise<void> {
    if (!this.webview) return;
    const generation = this.generation;
    const result = await this.webview.hide();
    if (!this.disposed && generation === this.generation)
      this.setSnapshot({ ...this.snapshot, visible: result.visible });
  }

  async updateBounds(bounds: T3WebViewBounds): Promise<void> {
    if (!this.webview) return;
    await this.webview.updateBounds(bounds);
  }

  async goBack(): Promise<T3WebViewGoBackResult> {
    if (!this.webview) return { handled: false, canGoBack: false };
    const generation = this.generation;
    const result = await this.webview.goBack();
    if (!this.disposed && generation === this.generation)
      this.setSnapshot({ ...this.snapshot, canGoBack: result.canGoBack });
    return result;
  }

  async clearProfile(profileId?: string): Promise<T3WebViewClearProfileResult> {
    if (!this.webview) {
      return {
        cleared: false,
        profileName: '',
        isolated: true,
        supported: false,
      };
    }
    return this.webview.clearProfile(profileId !== undefined ? { profileId } : {});
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelActive('disconnect');
    this.unsubscribeWebView?.();
    this.unsubscribeWebView = null;
    this.listeners.clear();
  }

  private async tryFlushPendingRecord(
    scope: PairingScope,
    record: BrowserSessionBindingRecord & { readonly kind: 'pending-revoke' },
    signal?: AbortSignal,
  ): Promise<WebViewFlushPendingOutcome> {
    const remote = await resolveBrowserSessionRemoteRevoke(
      this.remote,
      {
        baseUrl: record.baseUrl,
        grantId: record.grantId,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      },
      signal,
    );
    if (remote === 'pending') return 'pending';
    const revokedRecord: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'revoked',
      ...toBinding(record),
      reason: 'user-revoked',
      revokedAt: new Date(this.now()).toISOString(),
      ...(record.profileName !== undefined ? { profileName: record.profileName } : {}),
    };
    await this.store.replace(scope, revokedRecord).catch(() => undefined);
    return 'cleared';
  }

  private async detectLegacyOAuthError(
    scope: PairingScope,
    generation: number,
    key: string,
  ): Promise<WebViewLifecycleError | null> {
    if (!this.legacyStore) return null;
    const legacy = await this.legacyStore.load(scope).catch(() => null);
    if (!this.isCurrent(generation, key)) return null;
    if (isLegacyOAuthSessionRecord(legacy)) {
      return makeError('legacy-oauth-session', { retryable: false, requiresRescan: true });
    }
    return null;
  }

  private async projectRecord(
    scope: PairingScope,
    generation: number,
    key: string,
    record: BrowserSessionBindingRecord,
  ): Promise<WebViewLifecycleSnapshot> {
    if (record.kind === 'pairing-pending') {
      return this.markPairingConsumed(
        scope,
        generation,
        key,
        toBinding(record),
        record.profileName,
        'invite-already-consumed',
      );
    }
    if (record.kind === 'connected') {
      if (isBrowserSessionExpired(record, this.now())) {
        return this.expireConnectedRecord(scope, generation, key, record);
      }
      return this.setSnapshot({
        state: 'connected',
        session: sanitizeBrowserSessionBinding(record, this.now()),
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: false,
        error: null,
      });
    }
    if (record.kind === 'expired') {
      const errorReason: WebViewLifecycleErrorReason =
        record.reason === 'invite-expired' ? 'invite-expired' : 'session-expired';
      return this.setSnapshot({
        state: 'expired',
        session: sanitizeBrowserSessionBinding(record, this.now()),
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError(errorReason, { retryable: false, requiresRescan: true }),
      });
    }
    if (record.kind === 'pending-revoke') {
      return this.setSnapshot({
        state: 'pending-revoke',
        session: sanitizeBrowserSessionBinding(record, this.now()),
        visible: false,
        canGoBack: false,
        keyboard: EMPTY_KEYBOARD,
        requiresRescan: true,
        error: makeError('revoke-pending', { retryable: true, requiresRescan: true }),
      });
    }
    return this.setSnapshot({
      state: 'revoked',
      session: sanitizeBrowserSessionBinding(record, this.now()),
      visible: false,
      canGoBack: false,
      keyboard: EMPTY_KEYBOARD,
      requiresRescan: true,
      error: makeError(revokedErrorReason(record.reason), {
        retryable: false,
        requiresRescan: true,
      }),
    });
  }

  private async markPairingConsumed(
    scope: PairingScope,
    generation: number,
    key: string,
    binding: PairingBinding,
    profileName: string,
    errorReason: WebViewLifecycleErrorReason,
    revokedReason: BrowserSessionRevokedReason = 'invite-consumed',
    errorCode?: number,
  ): Promise<WebViewLifecycleSnapshot> {
    const revokedRecord: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'revoked',
      ...binding,
      reason: revokedReason,
      revokedAt: new Date(this.now()).toISOString(),
      profileName,
    };
    await this.replaceIfCurrent(scope, generation, key, revokedRecord, () =>
      this.isCurrent(generation, key),
    );
    if (!this.isCurrent(generation, key)) return this.snapshot;
    return this.setSnapshot({
      state: 'revoked',
      session: sanitizeBrowserSessionBinding(revokedRecord, this.now()),
      visible: false,
      canGoBack: false,
      keyboard: this.snapshot.keyboard,
      requiresRescan: true,
      error: makeError(errorReason, {
        retryable: false,
        requiresRescan: true,
        ...(errorCode !== undefined ? { errorCode } : {}),
      }),
    });
  }

  private async expireConnectedRecord(
    scope: PairingScope,
    generation: number,
    key: string,
    record: BrowserSessionBindingRecord & { readonly kind: 'connected' },
  ): Promise<WebViewLifecycleSnapshot> {
    const profileId =
      profileIdFromBrowserProfileName(record.profileName) ??
      deriveT3BrowserProfileId(scope, record);
    await this.closeWebViewBestEffort();
    await this.clearProfileBestEffort(profileId);
    const expiredRecord: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'expired',
      ...toBinding(record),
      reason: 'session-expired',
      expiredAt: new Date(this.now()).toISOString(),
      profileName: record.profileName,
    };
    await this.replaceIfCurrent(scope, generation, key, expiredRecord, () =>
      this.isCurrent(generation, key),
    );
    if (!this.isCurrent(generation, key)) return this.snapshot;
    return this.setSnapshot({
      state: 'expired',
      session: sanitizeBrowserSessionBinding(expiredRecord, this.now()),
      visible: false,
      canGoBack: false,
      keyboard: EMPTY_KEYBOARD,
      requiresRescan: true,
      error: makeError('session-expired', { retryable: false, requiresRescan: true }),
    });
  }

  private async revokeConnectedRecord(
    scope: PairingScope,
    generation: number,
    key: string,
    record: BrowserSessionBindingRecord & { readonly kind: 'connected' },
    reason: BrowserSessionRevokedReason,
  ): Promise<WebViewLifecycleSnapshot> {
    const profileId =
      profileIdFromBrowserProfileName(record.profileName) ??
      deriveT3BrowserProfileId(scope, record);
    await this.closeWebViewBestEffort();
    await this.clearProfileBestEffort(profileId);
    const revokedRecord: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'revoked',
      ...toBinding(record),
      reason,
      revokedAt: new Date(this.now()).toISOString(),
      profileName: record.profileName,
    };
    await this.replaceIfCurrent(scope, generation, key, revokedRecord, () =>
      this.isCurrent(generation, key),
    );
    if (!this.isCurrent(generation, key)) return this.snapshot;
    return this.setSnapshot({
      state: 'revoked',
      session: sanitizeBrowserSessionBinding(revokedRecord, this.now()),
      visible: false,
      canGoBack: false,
      keyboard: EMPTY_KEYBOARD,
      requiresRescan: true,
      error: makeError(revokedErrorReason(reason), {
        retryable: false,
        requiresRescan: true,
      }),
    });
  }

  private async replaceIfCurrent(
    scope: PairingScope,
    generation: number,
    key: string,
    record: BrowserSessionBindingRecord,
    isGuardCurrent: () => boolean,
  ): Promise<void> {
    if (!this.isCurrent(generation, key) || !isGuardCurrent()) return;
    try {
      await this.store.replace(scope, record);
    } catch {
      // Callers keep failing closed without exposing secrets.
    }
  }

  private attachWebViewListener(): void {
    if (!this.webview) return;
    this.unsubscribeWebView = this.webview.subscribe((event) => this.handleWebViewEvent(event));
  }

  private handleWebViewEvent(event: T3WebViewEvent): void {
    if (this.disposed) return;
    if (event.type === 'backCapability') {
      this.setSnapshot({ ...this.snapshot, canGoBack: event.canGoBack });
      return;
    }
    if (event.type === 'keyboardState') {
      this.setSnapshot({
        ...this.snapshot,
        keyboard: {
          visible: event.visible,
          height: event.height,
          heightPx: event.heightPx,
        },
      });
      return;
    }
    if (event.type === 'loadState') {
      this.setSnapshot({ ...this.snapshot, canGoBack: event.canGoBack });
      const waiter = this.activeLoadWaiter;
      if (!waiter || !this.isCurrent(waiter.generation, waiter.scopeKey)) return;
      if (event.state === 'start') return;
      this.activeLoadWaiter = null;
      if (event.state === 'finish') {
        if (event.url.length > 0) {
          const eventOrigin = normalizeT3BrowserOrigin(
            (() => {
              try {
                return new URL(event.url).origin;
              } catch {
                return '';
              }
            })(),
          );
          if (eventOrigin !== waiter.origin) {
            waiter.resolve({ ok: false, reason: 'origin-mismatch' });
            return;
          }
        }
        waiter.resolve({ ok: true, canGoBack: event.canGoBack });
        return;
      }
      waiter.resolve({
        ok: false,
        reason: 'load-failed',
        ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
      });
    }
  }

  private waitForLoad(
    origin: string,
    generation: number,
    scopeKey: string,
    signal: AbortSignal,
  ): Promise<LoadSettlement> {
    this.cancelLoadWaiter();
    if (signal.aborted) {
      return Promise.resolve({ ok: false, reason: 'aborted' });
    }
    return new Promise<LoadSettlement>((resolve) => {
      const onAbort = () => {
        if (this.activeLoadWaiter?.generation === generation) {
          this.activeLoadWaiter = null;
        }
        resolve({ ok: false, reason: 'aborted' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.activeLoadWaiter = {
        origin,
        generation,
        scopeKey,
        resolve: (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
      };
    });
  }

  private cancelLoadWaiter(): void {
    const waiter = this.activeLoadWaiter;
    this.activeLoadWaiter = null;
    waiter?.resolve({ ok: false, reason: 'aborted' });
  }

  private cancelActiveInPlace(): void {
    this.cancelLoadWaiter();
    if (this.activeController) {
      try {
        this.activeController.abort();
      } catch {
        // Best effort.
      }
      this.activeController = null;
    }
  }

  private cancelActive(reason: 'disconnect' | 'revoke' | 'switch'): void {
    this.generation += 1;
    this.cancelActiveInPlace();
    this.onInvalidated?.(reason);
  }

  private linkExternalAbort(
    external: AbortSignal | undefined,
    controller: AbortController,
  ): () => void {
    if (!external) return () => {};
    if (external.aborted) {
      controller.abort();
      return () => {};
    }
    const onAbort = () => controller.abort();
    external.addEventListener('abort', onAbort, { once: true });
    return () => external.removeEventListener('abort', onAbort);
  }

  private isCurrent(generation: number, key: string): boolean {
    return !this.disposed && this.generation === generation && this.activeScopeKey === key;
  }

  private async closeWebViewBestEffort(): Promise<void> {
    this.lastLoadedUrl = null;
    if (!this.webview) return;
    try {
      await this.webview.close();
    } catch {
      // Best effort teardown.
    }
  }

  private async clearProfileBestEffort(profileId: string): Promise<void> {
    if (!this.webview) return;
    try {
      await this.webview.clearProfile({ profileId });
    } catch {
      // Best effort cleanup for already-invalidated sessions.
    }
  }

  private setSnapshot(next: WebViewLifecycleSnapshot): WebViewLifecycleSnapshot {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        // Listener failures stay local.
      }
    }
    return next;
  }
}

export function createMobileT3WebViewSessionController(
  options: MobileT3WebViewSessionControllerOptions,
): MobileT3WebViewSessionController {
  return new MobileT3WebViewSessionController(options);
}
