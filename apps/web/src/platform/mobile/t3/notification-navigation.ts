/**
 * Runtime coordinator for mobile T3 approval notification navigation
 * (#1690 C-a-3c-5).
 *
 * Orchestrates the full click -> thread flow without storing long-lived
 * navigation targets inside Shell routes/history:
 * 1. receives sanitized `{ businessId, identityId }` click payload;
 * 2. stages the click during cold start while identity is still unresolved;
 *    discards immediately on confirmed identity mismatch;
 * 3. resolves structured approval target in priority order:
 *    (a) trusted notification detail structured target
 *    (b) local delivery-time registry (`notificationId <-> target`)
 *    (c) fallback to `/notifications` (ordinary/summary/unrecognized);
 * 4. validates expiry and current pairing binding (scope / origin /
 *    environment / profile / grant);
 * 5. navigates to `/?section=ai` preserving leave guards (aborts cleanly if
 *    the user cancels leaving a dirty form);
 * 6. waits for Workspace container ready + connected session (staging across
 *    disconnects and consuming automatically after reconnect);
 * 7. calls `webviewPort.navigateToThread(...)` targeting frozen upstream
 *    `/{environmentId}/{threadId}` and consumes the intent.
 *
 * Never infers thread/environment from title, body or arbitrary deep links,
 * and never triggers an approval popup or reimplements upstream approval UI.
 */
import type {
  MobileT3NavigateThreadFailureReason,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  PairingScope,
} from '@memoflow/app-vue/web-core';
import type { NotificationClickPayload } from '../notifications/native';
import {
  extractT3ApprovalNotificationTargetFromNotification,
  isT3ApprovalTargetExpired,
  validateT3ApprovalTargetBinding,
  type T3ApprovalNotificationTarget,
  type T3ApprovalNotificationTargetRegistry,
} from './notification-target';

export type ApprovalNavigationNoticeCode =
  | 'expired'
  | 'binding-mismatch'
  | 'unpaired'
  | 'unavailable'
  | 'reconnecting'
  | 'load-failed';

export const APPROVAL_NAVIGATION_NOTICE_I18N_KEYS: Readonly<
  Record<ApprovalNavigationNoticeCode, string>
> = Object.freeze({
  expired: 'shell.mobile.ai.workspace.approvalNavigation.expired',
  'binding-mismatch': 'shell.mobile.ai.workspace.approvalNavigation.bindingMismatch',
  unpaired: 'shell.mobile.ai.workspace.approvalNavigation.unpaired',
  unavailable: 'shell.mobile.ai.workspace.approvalNavigation.unavailable',
  reconnecting: 'shell.mobile.ai.workspace.approvalNavigation.reconnecting',
  'load-failed': 'shell.mobile.ai.workspace.approvalNavigation.loadFailed',
});

export const APPROVAL_NAVIGATION_NOTICE_FALLBACKS: Readonly<
  Record<ApprovalNavigationNoticeCode, string>
> = Object.freeze({
  expired: '审批提醒已过期，已为你打开通知中心。',
  'binding-mismatch': '该审批提醒与当前桌面端连接不匹配，已为你打开通知中心。',
  unpaired: '请先配对桌面端后再查看审批请求。',
  unavailable: '暂时无法打开目标会话，已为你打开通知中心。',
  reconnecting: '正在重连桌面端，连接恢复后将自动打开目标会话。',
  'load-failed': '打开目标会话失败，连接恢复后将自动重试。',
});

export type NotificationNavigationOutcome =
  | { readonly outcome: 'navigated'; readonly url: string; readonly reused: boolean }
  | {
      readonly outcome: 'staged';
      readonly reason: 'awaiting-identity' | 'awaiting-container' | 'awaiting-reconnect';
    }
  | {
      readonly outcome: 'fallback-inbox';
      readonly reason:
        | 'not-approval-target'
        | 'expired'
        | 'binding-mismatch'
        | 'invalid-target'
        | 'unavailable';
    }
  | {
      readonly outcome: 'fallback-pairing';
      readonly reason: 'unpaired' | 'session-unrecoverable';
    }
  | {
      readonly outcome: 'cancelled';
      readonly reason:
        | 'disposed'
        | 'identity-mismatch'
        | 'identity-switched'
        | 'leave-declined'
        | 'superseded'
        | 'duplicate';
    };

export interface NotificationNavigationCoordinatorOptions {
  readonly getIdentityId: () => string | null;
  readonly getScope: () => PairingScope | null;
  readonly webviewPort: MobileT3WebViewPort | null;
  readonly registry: Pick<T3ApprovalNotificationTargetRegistry, 'get' | 'delete' | 'hydrate'>;
  /** Source priority #1: trusted notification detail lookup (may return null or reject). */
  readonly loadNotificationDetail?: (
    identityId: string,
    notificationId: string,
  ) => Promise<unknown | null>;
  /** Ordinary notification fallback (`/notifications`). */
  readonly navigateToInbox: () => Promise<void> | void;
  /**
   * Navigate to AI section (`/?section=ai`) preserving leave guards.
   * Return `false` when a leave guard declined leaving the current screen.
   */
  readonly navigateToAiSection: () => Promise<boolean> | boolean;
  /** Non-silent user feedback for expiry, mismatch, unpair, or reconnect wait. */
  readonly notify?: (code: ApprovalNavigationNoticeCode) => void;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Optional container-ready probe (defaults to false until `setContainerReady(true)`). */
  readonly isContainerReady?: () => boolean;
}

export interface NotificationNavigationCoordinatorState {
  readonly hasPendingClick: boolean;
  readonly hasPendingTarget: boolean;
  readonly containerReady: boolean;
}

export interface NotificationNavigationCoordinator {
  handleClick(payload?: NotificationClickPayload): Promise<NotificationNavigationOutcome>;
  handleIdentityChange(identityId: string | null): Promise<NotificationNavigationOutcome | null>;
  setContainerReady(ready: boolean): Promise<NotificationNavigationOutcome | null>;
  handleSnapshot(
    snapshot: MobileT3WebViewLifecycleSnapshot,
  ): Promise<NotificationNavigationOutcome | null>;
  getState(): NotificationNavigationCoordinatorState;
  reset(): void;
  dispose(): void;
}

function isRetryableFailure(reason: MobileT3NavigateThreadFailureReason): boolean {
  return reason === 'network-unreachable' || reason === 'webview-load-failed';
}

function isPairingFallbackFailure(
  reason: MobileT3NavigateThreadFailureReason,
): reason is 'unpaired' | 'session-unrecoverable' {
  return reason === 'unpaired' || reason === 'session-unrecoverable';
}

function isSnapshotDisconnectedOrOffline(snapshot: MobileT3WebViewLifecycleSnapshot): boolean {
  if (snapshot.state === 'connected') {
    return snapshot.session?.canRecover === true && Boolean(snapshot.error?.retryable);
  }
  return false;
}

function isSnapshotNonRecoverable(
  snapshot: MobileT3WebViewLifecycleSnapshot,
): 'unpaired' | 'session-unrecoverable' | null {
  if (snapshot.state === 'unpaired') return 'unpaired';
  if (
    snapshot.state === 'expired' ||
    snapshot.state === 'revoked' ||
    snapshot.state === 'pending-revoke'
  ) {
    return 'session-unrecoverable';
  }
  if (snapshot.state === 'connected' && snapshot.session && !snapshot.session.canRecover) {
    return 'session-unrecoverable';
  }
  return null;
}

function clickKey(payload: NotificationClickPayload): string {
  return `${payload.identityId}\u0000${payload.businessId}`;
}

export function createNotificationNavigationCoordinator(
  options: NotificationNavigationCoordinatorOptions,
): NotificationNavigationCoordinator {
  const now = options.now ?? Date.now;
  const notify = options.notify ?? (() => undefined);

  let disposed = false;
  let epoch = 0;
  let activeIdentityId: string | null = options.getIdentityId() || null;
  let containerReady = options.isContainerReady?.() ?? false;
  let pendingClick: NotificationClickPayload | null = null;
  let pendingTarget: T3ApprovalNotificationTarget | null = null;
  let inFlightKey: string | null = null;
  let consumingPending = false;
  let awaitingReconnectNoticeSent = false;

  const normalizeIdentity = (value: string | null | undefined): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

  const clearPending = (): void => {
    pendingClick = null;
    pendingTarget = null;
    awaitingReconnectNoticeSent = false;
  };

  const fallbackInbox = async (
    reason: Extract<NotificationNavigationOutcome, { outcome: 'fallback-inbox' }>['reason'],
    notice?: ApprovalNavigationNoticeCode,
  ): Promise<NotificationNavigationOutcome> => {
    if (notice) notify(notice);
    await Promise.resolve(options.navigateToInbox()).catch(() => undefined);
    return { outcome: 'fallback-inbox', reason };
  };

  const fallbackPairing = async (
    reason: 'unpaired' | 'session-unrecoverable',
  ): Promise<NotificationNavigationOutcome> => {
    notify('unpaired');
    await Promise.resolve(options.navigateToAiSection()).catch(() => false);
    return { outcome: 'fallback-pairing', reason };
  };

  const resolveStructuredTarget = async (
    identityId: string,
    notificationId: string,
  ): Promise<T3ApprovalNotificationTarget | null> => {
    // Priority 1: trusted notification detail structured target.
    if (options.loadNotificationDetail) {
      try {
        const detail = await options.loadNotificationDetail(identityId, notificationId);
        const extracted = extractT3ApprovalNotificationTargetFromNotification(detail, identityId);
        if (extracted && extracted.identityId === identityId) {
          return extracted;
        }
      } catch {
        // Fall through to delivery-time registry, then inbox fallback.
      }
    }
    // Priority 2: local delivery-time registration (hydrated lazily for cold start).
    try {
      await options.registry.hydrate();
    } catch {
      // Continue with in-memory registry snapshot.
    }
    const registered = options.registry.get(identityId, notificationId);
    if (registered && registered.identityId === identityId) {
      return registered;
    }
    // Priority 3: ordinary / summary / unrecognized notification.
    return null;
  };

  const ensureHydratedSnapshot = async (
    scope: PairingScope,
    expectedEpoch: number,
  ): Promise<MobileT3WebViewLifecycleSnapshot | null> => {
    const port = options.webviewPort;
    if (!port) return null;
    const current = port.getSnapshot();
    if (current.state !== 'unpaired' || current.session !== null || current.error !== null) {
      return current;
    }
    try {
      const hydrated = await port.hydrate(scope);
      return epoch === expectedEpoch && !disposed ? hydrated : null;
    } catch {
      return epoch === expectedEpoch && !disposed ? port.getSnapshot() : null;
    }
  };

  const consumeTarget = async (
    target: T3ApprovalNotificationTarget,
    expectedEpoch: number,
    stageOnWait: boolean,
  ): Promise<NotificationNavigationOutcome> => {
    if (disposed || epoch !== expectedEpoch) {
      return { outcome: 'cancelled', reason: disposed ? 'disposed' : 'superseded' };
    }
    if (consumingPending) {
      return { outcome: 'cancelled', reason: 'duplicate' };
    }
    consumingPending = true;
    try {
      const currentIdentity = normalizeIdentity(options.getIdentityId());
      if (!currentIdentity || currentIdentity !== target.identityId) {
        clearPending();
        return { outcome: 'cancelled', reason: 'identity-mismatch' };
      }
      if (isT3ApprovalTargetExpired(target, now())) {
        clearPending();
        options.registry.delete(target.identityId, target.notificationId);
        return await fallbackInbox('expired', 'expired');
      }
      const scope = options.getScope();
      const port = options.webviewPort;
      if (!scope || !port || typeof port.navigateToThread !== 'function') {
        clearPending();
        return await fallbackInbox('unavailable', 'unavailable');
      }

      const snapshot = await ensureHydratedSnapshot(scope, expectedEpoch);
      if (!snapshot || disposed || epoch !== expectedEpoch) {
        return { outcome: 'cancelled', reason: disposed ? 'disposed' : 'superseded' };
      }

      const nonRecoverable = isSnapshotNonRecoverable(snapshot);
      if (nonRecoverable) {
        clearPending();
        return await fallbackPairing(nonRecoverable);
      }

      const bindingCheck = validateT3ApprovalTargetBinding(
        target,
        { scope, session: snapshot.session },
        now(),
      );
      if (!bindingCheck.ok) {
        clearPending();
        if (bindingCheck.reason === 'expired') {
          options.registry.delete(target.identityId, target.notificationId);
          return await fallbackInbox('expired', 'expired');
        }
        if (bindingCheck.reason === 'unpaired' || bindingCheck.reason === 'session-unrecoverable') {
          return await fallbackPairing(bindingCheck.reason);
        }
        return await fallbackInbox('binding-mismatch', 'binding-mismatch');
      }

      // Navigate to `/?section=ai` while respecting leave guards.
      const enteredAi = await Promise.resolve(options.navigateToAiSection()).catch(() => false);
      if (disposed || epoch !== expectedEpoch) {
        return { outcome: 'cancelled', reason: disposed ? 'disposed' : 'superseded' };
      }
      if (!enteredAi) {
        return { outcome: 'cancelled', reason: 'leave-declined' };
      }

      if (isSnapshotDisconnectedOrOffline(snapshot)) {
        pendingTarget = target;
        if (!awaitingReconnectNoticeSent) {
          awaitingReconnectNoticeSent = true;
          notify('reconnecting');
        }
        return { outcome: 'staged', reason: 'awaiting-reconnect' };
      }

      const isReadyNow = containerReady || options.isContainerReady?.() === true;
      if (!isReadyNow && stageOnWait) {
        pendingTarget = target;
        return { outcome: 'staged', reason: 'awaiting-container' };
      }

      const result = await port.navigateToThread(
        scope,
        {
          environmentId: target.environmentId,
          threadId: target.threadId,
          requestId: target.requestId,
          grantId: target.grantId,
        },
        { visible: true },
      );

      if (disposed || epoch !== expectedEpoch) {
        return { outcome: 'cancelled', reason: disposed ? 'disposed' : 'superseded' };
      }

      if (result.ok) {
        clearPending();
        return { outcome: 'navigated', url: result.url, reused: result.reused };
      }

      if (result.reason === 'cancelled' || result.reason === 'identity-switched') {
        return {
          outcome: 'cancelled',
          reason: result.reason === 'identity-switched' ? 'identity-switched' : 'superseded',
        };
      }

      if (isRetryableFailure(result.reason)) {
        pendingTarget = target;
        if (!awaitingReconnectNoticeSent) {
          awaitingReconnectNoticeSent = true;
          notify('load-failed');
        }
        return { outcome: 'staged', reason: 'awaiting-reconnect' };
      }

      clearPending();
      if (isPairingFallbackFailure(result.reason)) {
        return await fallbackPairing(result.reason);
      }
      if (result.reason === 'binding-mismatch' || result.reason === 'origin-mismatch') {
        return await fallbackInbox('binding-mismatch', 'binding-mismatch');
      }
      if (result.reason === 'invalid-target') {
        return await fallbackInbox('invalid-target', 'unavailable');
      }
      return await fallbackInbox('unavailable', 'unavailable');
    } finally {
      consumingPending = false;
    }
  };

  const processClick = async (
    payload: NotificationClickPayload,
  ): Promise<NotificationNavigationOutcome> => {
    const key = clickKey(payload);
    if (inFlightKey === key) {
      return { outcome: 'cancelled', reason: 'duplicate' };
    }
    const currentEpoch = ++epoch;
    inFlightKey = key;
    awaitingReconnectNoticeSent = false;
    try {
      const target = await resolveStructuredTarget(payload.identityId, payload.businessId);
      if (disposed || epoch !== currentEpoch) {
        return { outcome: 'cancelled', reason: disposed ? 'disposed' : 'superseded' };
      }
      if (!target) {
        clearPending();
        return await fallbackInbox('not-approval-target');
      }
      pendingClick = null;
      return await consumeTarget(target, currentEpoch, true);
    } finally {
      if (inFlightKey === key) inFlightKey = null;
    }
  };

  return {
    async handleClick(payload) {
      if (disposed) return { outcome: 'cancelled', reason: 'disposed' };
      if (!payload) {
        return await fallbackInbox('not-approval-target');
      }
      const currentIdentity = normalizeIdentity(options.getIdentityId());
      activeIdentityId = currentIdentity;
      // Cold start: identity has not been restored yet -> stage sanitized click.
      if (!currentIdentity) {
        pendingClick = {
          businessId: payload.businessId,
          identityId: payload.identityId,
        };
        pendingTarget = null;
        return { outcome: 'staged', reason: 'awaiting-identity' };
      }
      // Confirmed identity mismatch -> discard without navigating.
      if (payload.identityId !== currentIdentity) {
        return { outcome: 'cancelled', reason: 'identity-mismatch' };
      }
      return await processClick(payload);
    },

    async handleIdentityChange(nextIdentity) {
      if (disposed) return null;
      const normalized = normalizeIdentity(nextIdentity);
      const previous = activeIdentityId;
      activeIdentityId = normalized;

      if (normalized === null) {
        if (previous !== null) {
          // Confirmed logout -> cancel everything belonging to the old account.
          epoch += 1;
          inFlightKey = null;
          clearPending();
        }
        return null;
      }

      if (previous !== null && previous !== normalized) {
        // Account switch -> cancel pending work and drop old identity targets.
        epoch += 1;
        inFlightKey = null;
        const stalePending = pendingClick;
        clearPending();
        if (stalePending && stalePending.identityId === normalized) {
          return await processClick(stalePending);
        }
        return { outcome: 'cancelled', reason: 'identity-switched' };
      }

      // Cold-start identity resolution.
      if (pendingClick) {
        const staged = pendingClick;
        pendingClick = null;
        if (staged.identityId !== normalized) {
          return { outcome: 'cancelled', reason: 'identity-mismatch' };
        }
        return await processClick(staged);
      }

      if (pendingTarget && pendingTarget.identityId !== normalized) {
        clearPending();
        return { outcome: 'cancelled', reason: 'identity-mismatch' };
      }
      return null;
    },

    async setContainerReady(ready) {
      containerReady = ready;
      if (disposed || !ready || !pendingTarget) return null;
      const currentIdentity = normalizeIdentity(options.getIdentityId());
      if (!currentIdentity || pendingTarget.identityId !== currentIdentity) {
        clearPending();
        return { outcome: 'cancelled', reason: 'identity-mismatch' };
      }
      const target = pendingTarget;
      return await consumeTarget(target, epoch, false);
    },

    async handleSnapshot(snapshot) {
      if (disposed || !pendingTarget) return null;
      const target = pendingTarget;
      const currentIdentity = normalizeIdentity(options.getIdentityId());
      if (!currentIdentity || target.identityId !== currentIdentity) {
        clearPending();
        return { outcome: 'cancelled', reason: 'identity-mismatch' };
      }
      if (isT3ApprovalTargetExpired(target, now())) {
        clearPending();
        options.registry.delete(target.identityId, target.notificationId);
        return await fallbackInbox('expired', 'expired');
      }
      const nonRecoverable = isSnapshotNonRecoverable(snapshot);
      if (nonRecoverable) {
        clearPending();
        return await fallbackPairing(nonRecoverable);
      }
      if (snapshot.state === 'connected' && !snapshot.error?.retryable) {
        const isReadyNow = containerReady || options.isContainerReady?.() === true;
        if (!isReadyNow) return null;
        awaitingReconnectNoticeSent = false;
        return await consumeTarget(target, epoch, false);
      }
      return null;
    },

    getState: () => ({
      hasPendingClick: pendingClick !== null,
      hasPendingTarget: pendingTarget !== null,
      containerReady,
    }),

    reset() {
      epoch += 1;
      inFlightKey = null;
      clearPending();
      activeIdentityId = null;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      epoch += 1;
      inFlightKey = null;
      clearPending();
    },
  };
}
