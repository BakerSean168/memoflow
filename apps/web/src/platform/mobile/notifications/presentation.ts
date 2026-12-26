/**
 * Mobile notification presentation & in-app reminder fallback (#1690 E3-b).
 *
 * Owns:
 * - foreground in-app reminder banner state (single / merged summary / first-time denial prompt)
 * - ~5s auto-dismiss for notification banners without marking notifications read
 * - background-denied coalescing into one summary shown when returning to foreground
 * - identity-scoped invalidation so account switches/logouts drop stale callbacks & timers
 * - error/text sanitization so native exception details, tokens or URLs never surface
 */
import type {
  MobileNotificationBannerItem,
  MobileNotificationBannerState,
  MobileNotificationPermissionView,
  MobileNotificationPort,
} from '@memoflow/app-vue/web-core';
import type { NotificationClickPayload } from './native';
import type { NotificationPermissionController, NotificationPermissionReport } from './permission';

export const MOBILE_NOTIFICATION_AUTO_DISMISS_MS = 5_000;
const MAX_PRESENTED_KEYS = 1_000;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 240;
const TITLE_CONTROL_RE = /[\u0000-\u001f\u007f]+/gu;
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/gu;

export interface InAppReminderInput {
  readonly dedupKey: string;
  readonly identityId: string;
  readonly notificationId: string;
  readonly title: string;
  readonly body: string;
}

export type InAppReminderOutcome = 'presented' | 'queued' | 'duplicate' | 'stale';

/** Fixed safe error code; never leaks native error messages, tokens, URLs or stacks. */
export function sanitizeNotificationError(_cause: unknown): string {
  return 'native-notification-error';
}

export function sanitizeBannerTitle(raw: string): string {
  const cleaned = raw.replace(TITLE_CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return 'MemoFlow';
  return cleaned.length > MAX_TITLE_LENGTH ? `${cleaned.slice(0, MAX_TITLE_LENGTH - 1)}…` : cleaned;
}

export function sanitizeBannerBody(raw: string): string {
  const cleaned = raw
    .replace(BODY_CONTROL_RE, ' ')
    .replace(/\r\n?/gu, '\n')
    .replace(/\n{2,}/gu, '\n')
    .trim();
  return cleaned.length > MAX_BODY_LENGTH ? `${cleaned.slice(0, MAX_BODY_LENGTH - 1)}…` : cleaned;
}

function toPermissionView(report: NotificationPermissionReport): MobileNotificationPermissionView {
  return {
    state: report.state,
    canRequest: report.canRequest,
    canOpenSettings: report.canOpenSettings,
    hasRequestedBefore: report.hasRequestedBefore,
  };
}

const DEFAULT_PERMISSION_VIEW: MobileNotificationPermissionView = {
  state: 'unavailable',
  canRequest: false,
  canOpenSettings: false,
  hasRequestedBefore: false,
};

export interface MobileNotificationPresentationOptions {
  readonly permissionController: NotificationPermissionController;
  readonly getIdentityId: () => string | null;
  readonly onOpenNotification?: (payload?: NotificationClickPayload) => void;
  readonly autoDismissMs?: number;
  readonly initialForeground?: boolean;
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
}

export interface MobileNotificationPresentation {
  readonly port: MobileNotificationPort;
  readonly permissionController: NotificationPermissionController;
  getIdentityId(): string | null;
  syncIdentity(nextIdentityId?: string | null): void;
  setForeground(isForeground: boolean): void;
  isForeground(): boolean;
  showInApp(input: InAppReminderInput): InAppReminderOutcome;
  handleNativeClick(payload: NotificationClickPayload): boolean;
  clearForIdentity(): void;
  dispose(): void;
}

export function createMobileNotificationPresentation(
  options: MobileNotificationPresentationOptions,
): MobileNotificationPresentation {
  const autoDismissMs = options.autoDismissMs ?? MOBILE_NOTIFICATION_AUTO_DISMISS_MS;
  const setTimer = options.setTimeoutFn ?? setTimeout;
  const clearTimer = options.clearTimeoutFn ?? clearTimeout;
  const permissionController = options.permissionController;

  const bannerListeners = new Set<(state: MobileNotificationBannerState) => void>();
  const permissionListeners = new Set<(view: MobileNotificationPermissionView) => void>();
  const presentedKeys = new Set<string>();
  const backgroundQueue: InAppReminderInput[] = [];
  const deferredQueue: InAppReminderInput[] = [];

  let disposed = false;
  let epoch = 0;
  let seq = 0;
  let foreground =
    options.initialForeground ??
    (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden');
  let activeIdentityId: string | null = options.getIdentityId() || null;
  let pendingNativeClick: NotificationClickPayload | null = null;
  let currentBanner: MobileNotificationBannerItem | null = null;
  let autoDismissTimer: ReturnType<typeof setTimeout> | null = null;
  let deniedPromptShown = false;
  let currentPermission: MobileNotificationPermissionView = permissionController.getLastReport()
    ? toPermissionView(permissionController.getLastReport()!)
    : DEFAULT_PERMISSION_VIEW;

  const emitBanner = (): void => {
    const snapshot: MobileNotificationBannerState = { current: currentBanner };
    for (const listener of [...bannerListeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures stay isolated.
      }
    }
  };

  const emitPermission = (): void => {
    const snapshot = currentPermission;
    for (const listener of [...permissionListeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener failures stay isolated.
      }
    }
  };

  const cancelTimer = (): void => {
    if (autoDismissTimer !== null) {
      clearTimer(autoDismissTimer);
      autoDismissTimer = null;
    }
  };

  const scheduleAutoDismiss = (expectedKey: string, expectedEpoch: number): void => {
    cancelTimer();
    autoDismissTimer = setTimer(() => {
      autoDismissTimer = null;
      if (disposed || epoch !== expectedEpoch) return;
      if (currentBanner?.key !== expectedKey) return;
      currentBanner = null;
      emitBanner();
    }, autoDismissMs);
  };

  const rememberDedupKey = (key: string): void => {
    presentedKeys.add(key);
    if (presentedKeys.size > MAX_PRESENTED_KEYS) {
      const oldest = presentedKeys.values().next().value;
      if (oldest !== undefined) presentedKeys.delete(oldest);
    }
  };

  const setBanner = (next: MobileNotificationBannerItem | null, autoDismiss: boolean): void => {
    currentBanner = next;
    if (next && autoDismiss) {
      scheduleAutoDismiss(next.key, epoch);
    } else {
      cancelTimer();
    }
    emitBanner();
  };

  const showItemsInForeground = (items: readonly InAppReminderInput[]): void => {
    if (items.length === 0) return;
    if (items.length === 1) {
      const first = items[0]!;
      setBanner(
        {
          kind: 'single',
          key: first.dedupKey,
          notificationId: first.notificationId,
          title: sanitizeBannerTitle(first.title),
          body: sanitizeBannerBody(first.body),
        },
        true,
      );
      return;
    }
    seq += 1;
    setBanner(
      {
        kind: 'summary',
        key: `summary:${seq}`,
        count: items.length,
      },
      true,
    );
  };

  const clearState = (): void => {
    epoch += 1;
    cancelTimer();
    backgroundQueue.length = 0;
    deferredQueue.length = 0;
    if (currentBanner !== null) {
      currentBanner = null;
      emitBanner();
    }
  };

  const flushPendingNativeClick = (): void => {
    if (disposed || !activeIdentityId || !pendingNativeClick) return;
    const staged = pendingNativeClick;
    pendingNativeClick = null;
    if (staged.identityId !== activeIdentityId) return;
    try {
      options.onOpenNotification?.(staged);
    } catch {
      // Navigation failures stay local.
    }
  };

  const syncIdentity = (explicitNext?: string | null): void => {
    const resolved = explicitNext !== undefined ? explicitNext : options.getIdentityId();
    const normalized = resolved && resolved.trim() ? resolved : null;
    if (normalized === activeIdentityId) return;
    const previous = activeIdentityId;
    activeIdentityId = normalized;
    clearState();
    if (previous === null && normalized !== null) {
      flushPendingNativeClick();
    } else if (normalized === null && previous !== null) {
      pendingNativeClick = null;
    } else if (previous !== null && normalized !== null) {
      pendingNativeClick = null;
    }
  };

  const flushBackgroundQueue = (): void => {
    if (!foreground || disposed || backgroundQueue.length === 0) return;
    if (currentBanner?.kind === 'permission-denied') {
      deferredQueue.push(...backgroundQueue.splice(0));
      return;
    }
    const items = backgroundQueue.splice(0);
    if (currentBanner?.kind === 'single') {
      seq += 1;
      setBanner({ kind: 'summary', key: `summary:${seq}`, count: 1 + items.length }, true);
      return;
    }
    if (currentBanner?.kind === 'summary') {
      seq += 1;
      setBanner(
        { kind: 'summary', key: `summary:${seq}`, count: currentBanner.count + items.length },
        true,
      );
      return;
    }
    showItemsInForeground(items);
  };

  const flushDeferredQueue = (): void => {
    if (!foreground || disposed || deferredQueue.length === 0) return;
    const items = deferredQueue.splice(0);
    showItemsInForeground(items);
  };

  const updatePermissionView = (
    report: NotificationPermissionReport,
  ): MobileNotificationPermissionView => {
    const next = toPermissionView(report);
    const changed =
      currentPermission.state !== next.state ||
      currentPermission.canRequest !== next.canRequest ||
      currentPermission.canOpenSettings !== next.canOpenSettings ||
      currentPermission.hasRequestedBefore !== next.hasRequestedBefore;
    currentPermission = next;
    if (changed) emitPermission();
    return next;
  };

  const unsubscribeController = permissionController.subscribe((change) => {
    if (disposed) return;
    updatePermissionView(change.report);
    if (
      change.report.state === 'denied' &&
      change.previousState === 'prompt' &&
      !deniedPromptShown
    ) {
      deniedPromptShown = true;
      setBanner({ kind: 'permission-denied', key: 'permission-denied' }, false);
    }
  });

  const dismissBanner = (key?: string): void => {
    if (disposed || !currentBanner) return;
    if (key !== undefined && currentBanner.key !== key) return;
    const wasDeniedPrompt = currentBanner.kind === 'permission-denied';
    setBanner(null, false);
    if (wasDeniedPrompt) flushDeferredQueue();
  };

  const port: MobileNotificationPort = {
    getPermission: () => currentPermission,
    subscribePermission(listener) {
      permissionListeners.add(listener);
      return () => permissionListeners.delete(listener);
    },
    async checkPermission() {
      syncIdentity();
      const epochAtStart = epoch;
      try {
        const report = await permissionController.check();
        if (disposed || epoch !== epochAtStart) return currentPermission;
        return updatePermissionView(report);
      } catch {
        return currentPermission;
      }
    },
    async requestPermission() {
      syncIdentity();
      const epochAtStart = epoch;
      const previousState = permissionController.getLastReport()?.state ?? currentPermission.state;
      try {
        const report = await permissionController.requestEnable();
        if (disposed || epoch !== epochAtStart) return currentPermission;
        const view = updatePermissionView(report);
        if (report.state === 'denied' && !deniedPromptShown && previousState !== 'denied') {
          deniedPromptShown = true;
          setBanner({ kind: 'permission-denied', key: 'permission-denied' }, false);
        }
        return view;
      } catch {
        return currentPermission;
      }
    },
    async openSettings() {
      try {
        return await permissionController.openSettings();
      } catch {
        return false;
      }
    },

    getBanner: () => ({ current: currentBanner }),
    subscribeBanner(listener) {
      bannerListeners.add(listener);
      return () => bannerListeners.delete(listener);
    },
    dismissBanner,
    onBannerClick(item) {
      if (disposed) return;
      syncIdentity();
      dismissBanner(item.key);
      if (item.kind === 'permission-denied') {
        void permissionController.openSettings().catch(() => false);
        return;
      }
      if (!activeIdentityId) return;
      try {
        options.onOpenNotification?.(
          item.kind === 'single'
            ? { businessId: item.notificationId, identityId: activeIdentityId }
            : undefined,
        );
      } catch {
        // Navigation failures stay local.
      }
    },
  };

  return {
    port,
    permissionController,
    getIdentityId: () => {
      syncIdentity();
      return activeIdentityId;
    },
    syncIdentity,
    setForeground(isForeground: boolean) {
      if (disposed) return;
      syncIdentity();
      const wasForeground = foreground;
      foreground = isForeground;
      if (isForeground && !wasForeground) {
        void permissionController.onForegroundResumed().catch(() => undefined);
        flushBackgroundQueue();
      }
    },
    isForeground: () => foreground,
    showInApp(input: InAppReminderInput): InAppReminderOutcome {
      if (disposed) return 'stale';
      syncIdentity();
      if (!input.identityId || !activeIdentityId || input.identityId !== activeIdentityId) {
        return 'stale';
      }
      if (presentedKeys.has(input.dedupKey)) return 'duplicate';
      rememberDedupKey(input.dedupKey);

      if (!foreground) {
        backgroundQueue.push(input);
        return 'queued';
      }

      if (currentBanner?.kind === 'permission-denied') {
        deferredQueue.push(input);
        return 'queued';
      }
      if (currentBanner?.kind === 'single') {
        seq += 1;
        setBanner({ kind: 'summary', key: `summary:${seq}`, count: 2 }, true);
        return 'presented';
      }
      if (currentBanner?.kind === 'summary') {
        seq += 1;
        setBanner({ kind: 'summary', key: `summary:${seq}`, count: currentBanner.count + 1 }, true);
        return 'presented';
      }

      showItemsInForeground([input]);
      return 'presented';
    },
    handleNativeClick(payload: NotificationClickPayload): boolean {
      if (disposed) return false;
      syncIdentity();
      // Cold start: identity has not been restored yet -> stage the sanitized click.
      if (!activeIdentityId) {
        pendingNativeClick = {
          businessId: payload.businessId,
          identityId: payload.identityId,
        };
        return true;
      }
      // Confirmed identity mismatch -> discard immediately.
      if (payload.identityId !== activeIdentityId) return false;
      try {
        options.onOpenNotification?.(payload);
        return true;
      } catch {
        return false;
      }
    },
    clearForIdentity() {
      pendingNativeClick = null;
      clearState();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pendingNativeClick = null;
      unsubscribeController();
      clearState();
      presentedKeys.clear();
      bannerListeners.clear();
      permissionListeners.clear();
    },
  };
}
