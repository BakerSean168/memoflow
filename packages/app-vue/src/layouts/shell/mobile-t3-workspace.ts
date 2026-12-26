/**
 * Pure state, layout, action selection and async freshness helpers for the
 * mobile full-page T3 Code WebView workspace (#1690 C-a-3c-4).
 *
 * No Vue runtime, no Capacitor imports. Maps the six C-a-3c-3 lifecycle states
 * (`unpaired`, `pairing`, `connected`, `expired`, `revoked`, `pending-revoke`)
 * directly into explicit mobile AI workspace presentations and lifecycle
 * decisions without inventing custom permissions or scan-free recovery.
 */
import type { PairingScope } from '../../di/keys';
import type {
  MobileT3WebViewBounds,
  MobileT3WebViewKeyboardState,
  MobileT3WebViewLifecycleErrorReason,
  MobileT3WebViewLifecycleSnapshot,
} from './mobile-t3-webview-port';

/** Concrete UI forms rendered by the mobile AI workspace / guide shell. */
export type MobileT3WorkspaceMode =
  | 'sign-in-required'
  | 'unpaired'
  | 'legacy-oauth'
  | 'native-unavailable'
  | 'pairing'
  | 'workspace'
  | 'disconnected'
  | 'network-error'
  | 'expired'
  | 'revoked'
  | 'pending-revoke';

export type MobileT3PendingRevokeVariant = 'remote-pending' | 'profile-clear-failed';

export interface MobileT3WorkspaceViewInput {
  readonly isAuthenticated: boolean;
  readonly hasPort: boolean;
  readonly snapshot: MobileT3WebViewLifecycleSnapshot;
  /** True only after an explicit user disconnect until the next reconnect/pair. */
  readonly disconnected?: boolean;
  /** True when the native WebView container currently holds an open instance. */
  readonly hasOpenInstance?: boolean;
}

export interface MobileT3WorkspaceView {
  readonly mode: MobileT3WorkspaceMode;
  readonly showPairingForm: boolean;
  readonly showNativeWebView: boolean;
  readonly canRetry: boolean;
  readonly canReconnect: boolean;
  readonly canRetryRevoke: boolean;
  readonly canUnpair: boolean;
  readonly canCancelPairing: boolean;
  readonly requiresRescan: boolean;
  readonly pendingRevokeVariant: MobileT3PendingRevokeVariant | null;
  readonly errorReason: MobileT3WebViewLifecycleErrorReason | null;
}

export function createEmptyMobileT3Snapshot(): MobileT3WebViewLifecycleSnapshot {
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

/**
 * Derive the explicit workspace UI mode from auth, host availability,
 * six-state lifecycle snapshot and explicit disconnect intent.
 */
export function resolveMobileT3WorkspaceView(
  input: MobileT3WorkspaceViewInput,
): MobileT3WorkspaceView {
  const { isAuthenticated, hasPort, snapshot, disconnected = false } = input;
  const errorReason = snapshot.error?.reason ?? null;

  if (!isAuthenticated) {
    return {
      mode: 'sign-in-required',
      showPairingForm: false,
      showNativeWebView: false,
      canRetry: false,
      canReconnect: false,
      canRetryRevoke: false,
      canUnpair: false,
      canCancelPairing: false,
      requiresRescan: false,
      pendingRevokeVariant: null,
      errorReason,
    };
  }

  if (!hasPort || errorReason === 'native-unavailable') {
    return {
      mode: 'native-unavailable',
      showPairingForm: false,
      showNativeWebView: false,
      canRetry: true,
      canReconnect: false,
      canRetryRevoke: false,
      canUnpair: false,
      canCancelPairing: false,
      requiresRescan: false,
      pendingRevokeVariant: null,
      errorReason: hasPort ? errorReason : 'native-unavailable',
    };
  }

  switch (snapshot.state) {
    case 'pairing':
      return {
        mode: 'pairing',
        showPairingForm: false,
        showNativeWebView: false,
        canRetry: false,
        canReconnect: false,
        canRetryRevoke: false,
        canUnpair: false,
        canCancelPairing: true,
        requiresRescan: false,
        pendingRevokeVariant: null,
        errorReason,
      };
    case 'connected': {
      const canRecover = snapshot.session?.canRecover === true;
      if (!canRecover) {
        return {
          mode: 'expired',
          showPairingForm: true,
          showNativeWebView: false,
          canRetry: false,
          canReconnect: false,
          canRetryRevoke: false,
          canUnpair: false,
          canCancelPairing: false,
          requiresRescan: true,
          pendingRevokeVariant: null,
          errorReason: errorReason ?? 'session-expired',
        };
      }
      if (snapshot.error?.retryable) {
        return {
          mode: 'network-error',
          showPairingForm: false,
          showNativeWebView: false,
          canRetry: true,
          canReconnect: true,
          canRetryRevoke: false,
          canUnpair: true,
          canCancelPairing: false,
          requiresRescan: false,
          pendingRevokeVariant: null,
          errorReason,
        };
      }
      if (disconnected) {
        return {
          mode: 'disconnected',
          showPairingForm: false,
          showNativeWebView: false,
          canRetry: false,
          canReconnect: true,
          canRetryRevoke: false,
          canUnpair: true,
          canCancelPairing: false,
          requiresRescan: false,
          pendingRevokeVariant: null,
          errorReason,
        };
      }
      if (snapshot.error && snapshot.requiresRescan) {
        return {
          mode: 'revoked',
          showPairingForm: true,
          showNativeWebView: false,
          canRetry: false,
          canReconnect: false,
          canRetryRevoke: false,
          canUnpair: false,
          canCancelPairing: false,
          requiresRescan: true,
          pendingRevokeVariant: null,
          errorReason,
        };
      }
      return {
        mode: 'workspace',
        showPairingForm: false,
        showNativeWebView: true,
        canRetry: false,
        canReconnect: false,
        canRetryRevoke: false,
        canUnpair: true,
        canCancelPairing: false,
        requiresRescan: false,
        pendingRevokeVariant: null,
        errorReason,
      };
    }
    case 'expired':
      return {
        mode: 'expired',
        showPairingForm: true,
        showNativeWebView: false,
        canRetry: false,
        canReconnect: false,
        canRetryRevoke: false,
        canUnpair: false,
        canCancelPairing: false,
        requiresRescan: true,
        pendingRevokeVariant: null,
        errorReason: errorReason ?? 'session-expired',
      };
    case 'revoked':
      return {
        mode: 'revoked',
        showPairingForm: true,
        showNativeWebView: false,
        canRetry: false,
        canReconnect: false,
        canRetryRevoke: false,
        canUnpair: false,
        canCancelPairing: false,
        requiresRescan: true,
        pendingRevokeVariant: null,
        errorReason: errorReason ?? 'session-revoked',
      };
    case 'pending-revoke':
      return {
        mode: 'pending-revoke',
        showPairingForm: false,
        showNativeWebView: false,
        canRetry: false,
        canReconnect: false,
        canRetryRevoke: true,
        canUnpair: false,
        canCancelPairing: false,
        requiresRescan: true,
        pendingRevokeVariant:
          errorReason === 'profile-clear-failed' ? 'profile-clear-failed' : 'remote-pending',
        errorReason: errorReason ?? 'revoke-pending',
      };
    case 'unpaired':
    default: {
      if (errorReason === 'legacy-oauth-session') {
        return {
          mode: 'legacy-oauth',
          showPairingForm: true,
          showNativeWebView: false,
          canRetry: false,
          canReconnect: false,
          canRetryRevoke: false,
          canUnpair: false,
          canCancelPairing: false,
          requiresRescan: true,
          pendingRevokeVariant: null,
          errorReason,
        };
      }
      return {
        mode: 'unpaired',
        showPairingForm: true,
        showNativeWebView: false,
        canRetry: errorReason === 'storage-error',
        canReconnect: false,
        canRetryRevoke: false,
        canUnpair: false,
        canCancelPairing: false,
        requiresRescan: snapshot.requiresRescan,
        pendingRevokeVariant: null,
        errorReason,
      };
    }
  }
}

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Convert a placeholder element's DOMRect (CSS px) directly into dp bounds
 * expected by `MobileT3WebViewPlugin`. Never multiplies by `devicePixelRatio`
 * because the Android WebView layout API consumes CSS px / dp directly.
 * Returns `null` when the rect is empty or invalid.
 */
export function computeMobileT3WebViewBounds(
  rect: RectLike | null | undefined,
): MobileT3WebViewBounds | null {
  if (!rect) return null;
  const { left, top, width, height } = rect;
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  const roundedWidth = Math.round(width);
  const roundedHeight = Math.round(height);
  if (roundedWidth <= 0 || roundedHeight <= 0) return null;
  return {
    x: Math.max(0, Math.round(left)),
    y: Math.max(0, Math.round(top)),
    width: roundedWidth,
    height: roundedHeight,
  };
}

/** True when two bound objects represent the exact same dp rectangle. */
export function areMobileT3WebViewBoundsEqual(
  a: MobileT3WebViewBounds | null | undefined,
  b: MobileT3WebViewBounds | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export type MobileT3LifecycleAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'hide' }
  | { readonly kind: 'update-bounds'; readonly bounds: MobileT3WebViewBounds }
  | { readonly kind: 'show'; readonly bounds: MobileT3WebViewBounds }
  | { readonly kind: 'connect'; readonly bounds: MobileT3WebViewBounds };

export interface MobileT3LifecycleActionInput {
  readonly snapshot: MobileT3WebViewLifecycleSnapshot;
  /** True only when the native container has an active live WebView instance. */
  readonly hasOpenInstance: boolean;
  /** True while the AI workspace route is active and visible. */
  readonly active: boolean;
  /** True when the app is in foreground (`visibilityState === 'visible'`). */
  readonly foreground: boolean;
  /** True when any modal overlay / sheet / dialog covers the page. */
  readonly overlayOpen: boolean;
  /** True when the user explicitly tapped Disconnect. */
  readonly disconnected: boolean;
  /** Latest measured placeholder bounds, or `null` before layout settles. */
  readonly bounds: MobileT3WebViewBounds | null;
  /** Bounds last sent to `updateBounds` (for deduplication). */
  readonly lastSentBounds?: MobileT3WebViewBounds | null;
}

/**
 * Choose the single next native container action.
 *
 * Critically distinguishes "opened but hidden" (`hasOpenInstance === true &&
 * !snapshot.visible` -> `show`) from "only recoverable persisted binding"
 * (`hasOpenInstance === false && snapshot.state === 'connected'` -> `connect`
 * once valid bounds exist). Never calls `show()` on a closed container.
 */
export function selectMobileT3LifecycleAction(
  input: MobileT3LifecycleActionInput,
): MobileT3LifecycleAction {
  const {
    snapshot,
    hasOpenInstance,
    active,
    foreground,
    overlayOpen,
    disconnected,
    bounds,
    lastSentBounds,
  } = input;

  const shouldHide =
    !active ||
    !foreground ||
    overlayOpen ||
    disconnected ||
    snapshot.state !== 'connected' ||
    snapshot.session?.canRecover !== true ||
    Boolean(snapshot.error?.retryable) ||
    Boolean(snapshot.error && snapshot.requiresRescan);

  if (shouldHide) {
    return snapshot.visible ? { kind: 'hide' } : { kind: 'none' };
  }

  // Need positive bounds before opening or showing the native WebView.
  if (!bounds) return { kind: 'none' };

  if (!hasOpenInstance) {
    return { kind: 'connect', bounds };
  }

  if (!snapshot.visible) {
    return { kind: 'show', bounds };
  }

  if (!areMobileT3WebViewBoundsEqual(bounds, lastSentBounds)) {
    return { kind: 'update-bounds', bounds };
  }

  return { kind: 'none' };
}

/** Serialize a `PairingScope` for staleness comparisons. */
export function mobileT3ScopeKey(scope: PairingScope | null | undefined): string | null {
  return scope ? `${scope.serverOrigin}\u0000${scope.identityId}` : null;
}

/** Guard async callbacks against stale revisions or switched identities. */
export function isMobileT3AsyncCurrent(input: {
  readonly expectedRevision: number;
  readonly currentRevision: number;
  readonly expectedScopeKey: string | null;
  readonly currentScopeKey: string | null;
  readonly disposed?: boolean;
}): boolean {
  if (input.disposed) return false;
  if (input.expectedRevision !== input.currentRevision) return false;
  return input.expectedScopeKey === input.currentScopeKey;
}

/**
 * Merge native WebView IME state with Shell Web viewport detection. Only an
 * active AI section lets the native keyboard collapse the bottom bar.
 */
export function resolveMobileT3KeyboardOpen(input: {
  readonly webKeyboardOpen: boolean;
  readonly nativeKeyboard: MobileT3WebViewKeyboardState | null | undefined;
  readonly isAiSectionActive: boolean;
}): boolean {
  if (input.webKeyboardOpen) return true;
  if (!input.isAiSectionActive) return false;
  return input.nativeKeyboard?.visible === true;
}

/** Map a lifecycle error reason to its shell i18n message key. */
export function mobileT3ErrorMessageKey(
  reason: MobileT3WebViewLifecycleErrorReason | null | undefined,
): string | null {
  switch (reason) {
    case 'invite-expired':
      return 'shell.mobile.ai.workspace.errors.inviteExpired';
    case 'session-expired':
      return 'shell.mobile.ai.workspace.errors.sessionExpired';
    case 'invite-invalid':
      return 'shell.mobile.ai.workspace.errors.inviteInvalid';
    case 'invite-already-consumed':
      return 'shell.mobile.ai.workspace.errors.inviteAlreadyConsumed';
    case 'pairing-cancelled':
      return 'shell.mobile.ai.workspace.errors.pairingCancelled';
    case 'identity-switched':
      return 'shell.mobile.ai.workspace.errors.identitySwitched';
    case 'origin-mismatch':
      return 'shell.mobile.ai.workspace.errors.originMismatch';
    case 'network-unreachable':
      return 'shell.mobile.ai.workspace.errors.networkUnreachable';
    case 'native-unavailable':
      return 'shell.mobile.ai.workspace.errors.nativeUnavailable';
    case 'storage-error':
      return 'shell.mobile.ai.workspace.errors.storageError';
    case 'profile-clear-failed':
      return 'shell.mobile.ai.workspace.errors.profileClearFailed';
    case 'session-revoked':
      return 'shell.mobile.ai.workspace.errors.sessionRevoked';
    case 'revoke-pending':
      return 'shell.mobile.ai.workspace.errors.revokePending';
    case 'webview-load-failed':
      return 'shell.mobile.ai.workspace.errors.webviewLoadFailed';
    case 'legacy-oauth-session':
      return 'shell.mobile.ai.workspace.errors.legacyOauthSession';
    case 'pairing-rejected':
      return 'shell.mobile.ai.workspace.errors.pairingRejected';
    default:
      return null;
  }
}
