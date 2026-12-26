import { describe, expect, it } from 'vitest';
import type { MobileT3WebViewLifecycleSnapshot } from './mobile-t3-webview-port';
import {
  areMobileT3WebViewBoundsEqual,
  computeMobileT3WebViewBounds,
  createEmptyMobileT3Snapshot,
  isMobileT3AsyncCurrent,
  mobileT3ErrorMessageKey,
  resolveMobileT3KeyboardOpen,
  resolveMobileT3WorkspaceView,
  selectMobileT3LifecycleAction,
} from './mobile-t3-workspace';

const CONNECTED_SESSION = {
  mode: 'browser-session' as const,
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'b-123456',
  grantId: 'grant-a',
  profileName: 'memoflow_t3_b-123456',
  label: 'Desktop A',
  canRecover: true,
};

function makeSnapshot(
  overrides: Partial<MobileT3WebViewLifecycleSnapshot> = {},
): MobileT3WebViewLifecycleSnapshot {
  return {
    ...createEmptyMobileT3Snapshot(),
    ...overrides,
  };
}

describe('resolveMobileT3WorkspaceView', () => {
  it('maps unauthenticated, native-unavailable and legacy OAuth states explicitly', () => {
    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: false,
        hasPort: true,
        snapshot: makeSnapshot(),
      }).mode,
    ).toBe('sign-in-required');

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: false,
        snapshot: makeSnapshot(),
      }),
    ).toMatchObject({
      mode: 'native-unavailable',
      showNativeWebView: false,
      canRetry: true,
      errorReason: 'native-unavailable',
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'unpaired',
          requiresRescan: true,
          error: {
            reason: 'legacy-oauth-session',
            message: 'legacy',
            retryable: false,
            requiresRescan: true,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'legacy-oauth',
      showPairingForm: true,
      requiresRescan: true,
    });
  });

  it('maps all six lifecycle states to exact page modes without scan-free recovery after revoke', () => {
    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({ state: 'unpaired' }),
      }),
    ).toMatchObject({ mode: 'unpaired', showPairingForm: true, showNativeWebView: false });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({ state: 'pairing' }),
      }),
    ).toMatchObject({ mode: 'pairing', canCancelPairing: true, showPairingForm: false });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({ state: 'connected', session: CONNECTED_SESSION }),
      }),
    ).toMatchObject({ mode: 'workspace', showNativeWebView: true, canUnpair: true });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({ state: 'connected', session: CONNECTED_SESSION }),
        disconnected: true,
      }),
    ).toMatchObject({
      mode: 'disconnected',
      showNativeWebView: false,
      canReconnect: true,
      canUnpair: true,
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'connected',
          session: CONNECTED_SESSION,
          error: {
            reason: 'network-unreachable',
            message: 'offline',
            retryable: true,
            requiresRescan: false,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'network-error',
      showNativeWebView: false,
      canRetry: true,
      requiresRescan: false,
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'expired',
          requiresRescan: true,
          error: {
            reason: 'session-expired',
            message: 'expired',
            retryable: false,
            requiresRescan: true,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'expired',
      showPairingForm: true,
      requiresRescan: true,
      canReconnect: false,
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'revoked',
          requiresRescan: true,
          error: {
            reason: 'session-revoked',
            message: 'revoked',
            retryable: false,
            requiresRescan: true,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'revoked',
      showPairingForm: true,
      requiresRescan: true,
      canReconnect: false,
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'pending-revoke',
          requiresRescan: true,
          error: {
            reason: 'revoke-pending',
            message: 'pending',
            retryable: true,
            requiresRescan: true,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'pending-revoke',
      pendingRevokeVariant: 'remote-pending',
      canRetryRevoke: true,
      requiresRescan: true,
      canReconnect: false,
    });

    expect(
      resolveMobileT3WorkspaceView({
        isAuthenticated: true,
        hasPort: true,
        snapshot: makeSnapshot({
          state: 'pending-revoke',
          requiresRescan: true,
          error: {
            reason: 'profile-clear-failed',
            message: 'clear failed',
            retryable: true,
            requiresRescan: true,
          },
        }),
      }),
    ).toMatchObject({
      mode: 'pending-revoke',
      pendingRevokeVariant: 'profile-clear-failed',
      canRetryRevoke: true,
      requiresRescan: true,
    });
  });
});

describe('computeMobileT3WebViewBounds', () => {
  it('uses rounded CSS px / dp directly without multiplying by devicePixelRatio and rejects empty rects', () => {
    expect(
      computeMobileT3WebViewBounds({ left: -2.4, top: 44.6, width: 390.2, height: 700.8 }),
    ).toEqual({
      x: 0,
      y: 45,
      width: 390,
      height: 701,
    });
    expect(computeMobileT3WebViewBounds({ left: 0, top: 0, width: 0, height: 500 })).toBeNull();
    expect(computeMobileT3WebViewBounds({ left: 0, top: 0, width: 300, height: 0 })).toBeNull();
    expect(computeMobileT3WebViewBounds(null)).toBeNull();
    expect(
      areMobileT3WebViewBoundsEqual(
        { x: 0, y: 45, width: 390, height: 701 },
        { x: 0, y: 45, width: 390, height: 701 },
      ),
    ).toBe(true);
    expect(
      areMobileT3WebViewBoundsEqual(
        { x: 0, y: 45, width: 390, height: 701 },
        { x: 0, y: 45, width: 701, height: 390 },
      ),
    ).toBe(false);
  });
});

describe('selectMobileT3LifecycleAction', () => {
  const BOUNDS = { x: 0, y: 44, width: 390, height: 700 };

  it('distinguishes recoverable binding (connect) from opened-but-hidden instance (show)', () => {
    const hiddenConnected = makeSnapshot({
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: false,
    });

    // Hydrated/disconnected binding with NO open native WebView MUST connect(), never show().
    expect(
      selectMobileT3LifecycleAction({
        snapshot: hiddenConnected,
        hasOpenInstance: false,
        active: true,
        foreground: true,
        overlayOpen: false,
        disconnected: false,
        bounds: BOUNDS,
      }),
    ).toEqual({ kind: 'connect', bounds: BOUNDS });

    // Live instance that was hidden (tab switch, overlay, background) MUST show(), not reload.
    expect(
      selectMobileT3LifecycleAction({
        snapshot: hiddenConnected,
        hasOpenInstance: true,
        active: true,
        foreground: true,
        overlayOpen: false,
        disconnected: false,
        bounds: BOUNDS,
      }),
    ).toEqual({ kind: 'show', bounds: BOUNDS });

    // Waits until positive bounds exist before opening/showing.
    expect(
      selectMobileT3LifecycleAction({
        snapshot: hiddenConnected,
        hasOpenInstance: false,
        active: true,
        foreground: true,
        overlayOpen: false,
        disconnected: false,
        bounds: null,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('deduplicates bounds updates and hides on overlay, background, inactive or explicit disconnect', () => {
    const visibleConnected = makeSnapshot({
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: true,
    });

    expect(
      selectMobileT3LifecycleAction({
        snapshot: visibleConnected,
        hasOpenInstance: true,
        active: true,
        foreground: true,
        overlayOpen: false,
        disconnected: false,
        bounds: BOUNDS,
        lastSentBounds: BOUNDS,
      }),
    ).toEqual({ kind: 'none' });

    const rotated = { x: 0, y: 24, width: 844, height: 312 };
    expect(
      selectMobileT3LifecycleAction({
        snapshot: visibleConnected,
        hasOpenInstance: true,
        active: true,
        foreground: true,
        overlayOpen: false,
        disconnected: false,
        bounds: rotated,
        lastSentBounds: BOUNDS,
      }),
    ).toEqual({ kind: 'update-bounds', bounds: rotated });

    for (const override of [
      { active: false },
      { foreground: false },
      { overlayOpen: true },
      { disconnected: true },
    ]) {
      expect(
        selectMobileT3LifecycleAction({
          snapshot: visibleConnected,
          hasOpenInstance: true,
          active: true,
          foreground: true,
          overlayOpen: false,
          disconnected: false,
          bounds: BOUNDS,
          ...override,
        }),
      ).toEqual({ kind: 'hide' });
    }
  });
});

describe('async freshness, keyboard merge and error key helpers', () => {
  it('checks async revision, scope and disposal', () => {
    expect(
      isMobileT3AsyncCurrent({
        expectedRevision: 3,
        currentRevision: 3,
        expectedScopeKey: 'a',
        currentScopeKey: 'a',
      }),
    ).toBe(true);
    expect(
      isMobileT3AsyncCurrent({
        expectedRevision: 2,
        currentRevision: 3,
        expectedScopeKey: 'a',
        currentScopeKey: 'a',
      }),
    ).toBe(false);
    expect(
      isMobileT3AsyncCurrent({
        expectedRevision: 3,
        currentRevision: 3,
        expectedScopeKey: 'a',
        currentScopeKey: 'b',
      }),
    ).toBe(false);
    expect(
      isMobileT3AsyncCurrent({
        expectedRevision: 3,
        currentRevision: 3,
        expectedScopeKey: 'a',
        currentScopeKey: 'a',
        disposed: true,
      }),
    ).toBe(false);
  });

  it('merges native keyboard state only while the AI section is active', () => {
    expect(
      resolveMobileT3KeyboardOpen({
        webKeyboardOpen: false,
        nativeKeyboard: { visible: true, height: 280, heightPx: 840 },
        isAiSectionActive: true,
      }),
    ).toBe(true);
    expect(
      resolveMobileT3KeyboardOpen({
        webKeyboardOpen: false,
        nativeKeyboard: { visible: true, height: 280, heightPx: 840 },
        isAiSectionActive: false,
      }),
    ).toBe(false);
    expect(
      resolveMobileT3KeyboardOpen({
        webKeyboardOpen: true,
        nativeKeyboard: { visible: false, height: 0, heightPx: 0 },
        isAiSectionActive: false,
      }),
    ).toBe(true);
  });

  it('maps known lifecycle error reasons to i18n keys', () => {
    expect(mobileT3ErrorMessageKey('session-expired')).toBe(
      'shell.mobile.ai.workspace.errors.sessionExpired',
    );
    expect(mobileT3ErrorMessageKey('legacy-oauth-session')).toBe(
      'shell.mobile.ai.workspace.errors.legacyOauthSession',
    );
    expect(mobileT3ErrorMessageKey(null)).toBeNull();
  });
});
