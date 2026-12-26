import { describe, expect, it, vi } from 'vitest';
import type {
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  PairingScope,
} from '@memoflow/app-vue/web-core';
import { createNotificationNavigationCoordinator } from './notification-navigation';
import {
  createT3ApprovalNotificationTargetRegistry,
  type T3ApprovalNotificationTarget,
} from './notification-target';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const FUTURE = '2026-12-26T13:00:00.000Z';
const PAST = '2026-12-26T11:00:00.000Z';

const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow.example.test',
  identityId: 'IdentityId_account-1',
};

const CONNECTED_SNAPSHOT: MobileT3WebViewLifecycleSnapshot = {
  state: 'connected',
  session: {
    mode: 'browser-session',
    baseUrl: 'http://192.168.1.20:4001',
    environmentId: 'env-a',
    identityId: 'desktop-id-a',
    profileId: 'b-profile-a',
    grantId: 'grant-a',
    profileName: 'memoflow_t3_b-profile-a',
    canRecover: true,
  },
  visible: false,
  canGoBack: false,
  keyboard: { visible: false, height: 0, heightPx: 0 },
  requiresRescan: false,
  error: null,
};

const TARGET_A: T3ApprovalNotificationTarget = {
  kind: 't3-approval',
  notificationId: 'notif-1',
  identityId: SCOPE_A.identityId,
  environmentId: 'env-a',
  threadId: 'thread-42',
  requestId: 'req-99',
  grantId: 'grant-a',
  serverOrigin: SCOPE_A.serverOrigin,
  baseUrl: 'http://192.168.1.20:4001',
  profileId: 'b-profile-a',
  expiresAt: FUTURE,
};

function createPort(initial: MobileT3WebViewLifecycleSnapshot = CONNECTED_SNAPSHOT) {
  let snapshot = initial;
  const port: MobileT3WebViewPort = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    hydrate: vi.fn(async () => snapshot),
    pair: vi.fn(async () => snapshot),
    connect: vi.fn(async () => snapshot),
    reconnect: vi.fn(async () => snapshot),
    retry: vi.fn(async () => snapshot),
    disconnect: vi.fn(async () => snapshot),
    revoke: vi.fn(async () => ({ remote: 'revoked' as const, snapshot })),
    flushPendingRevoke: vi.fn(async () => 'none' as const),
    handleIdentitySwitch: vi.fn(async () => snapshot),
    show: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    updateBounds: vi.fn(async () => undefined),
    goBack: vi.fn(async () => ({ handled: false, canGoBack: false })),
    clearProfile: vi.fn(async () => ({
      cleared: true,
      profileName: 'memoflow_t3_b-profile-a',
      isolated: true,
      supported: true,
    })),
    navigateToThread: vi.fn(async (_scope, target) => ({
      ok: true as const,
      url: `http://192.168.1.20:4001/${target.environmentId}/${target.threadId}`,
      reused: true,
      canGoBack: true,
    })),
  };
  return {
    port,
    setSnapshot(next: MobileT3WebViewLifecycleSnapshot) {
      snapshot = next;
    },
  };
}

describe('createNotificationNavigationCoordinator (#1690 C-a-3c-5)', () => {
  it('prefers trusted notification detail target over delivery registry and falls back to inbox for ordinary notifications', async () => {
    const { port } = createPort();
    const registry = createT3ApprovalNotificationTargetRegistry({ now: () => NOW });
    registry.register({ ...TARGET_A, threadId: 'thread-registry' });
    const navigateToInbox = vi.fn();
    const navigateToAiSection = vi.fn(() => true);
    const coordinator = createNotificationNavigationCoordinator({
      getIdentityId: () => SCOPE_A.identityId,
      getScope: () => SCOPE_A,
      webviewPort: port,
      registry,
      isContainerReady: () => true,
      loadNotificationDetail: async (_identityId, notificationId) => {
        if (notificationId === 'notif-1') {
          return {
            id: 'notif-1',
            identityId: SCOPE_A.identityId,
            metadata: {
              data: {
                kind: 't3-approval',
                environmentId: 'env-a',
                threadId: 'thread-detail',
                requestId: 'req-detail',
                grantId: 'grant-a',
              },
            },
          };
        }
        return {
          id: notificationId,
          identityId: SCOPE_A.identityId,
          title: 'Open /env-a/thread-999',
          content: 'Do not infer from text',
        };
      },
      navigateToInbox,
      navigateToAiSection,
      now: () => NOW,
    });

    const detailOutcome = await coordinator.handleClick({
      businessId: 'notif-1',
      identityId: SCOPE_A.identityId,
    });
    expect(detailOutcome).toEqual({
      outcome: 'navigated',
      url: 'http://192.168.1.20:4001/env-a/thread-detail',
      reused: true,
    });
    expect(navigateToAiSection).toHaveBeenCalledTimes(1);
    expect(navigateToInbox).not.toHaveBeenCalled();

    // Ordinary notification falls back to /notifications even if text contains a thread path.
    const plainOutcome = await coordinator.handleClick({
      businessId: 'notif-plain',
      identityId: SCOPE_A.identityId,
    });
    expect(plainOutcome).toEqual({
      outcome: 'fallback-inbox',
      reason: 'not-approval-target',
    });
    expect(navigateToInbox).toHaveBeenCalledTimes(1);
  });

  it('stages cold-start clicks while identity is unresolved, resumes on match, and discards on mismatch', async () => {
    const { port } = createPort();
    const registry = createT3ApprovalNotificationTargetRegistry({ now: () => NOW });
    registry.register(TARGET_A);
    let identityId: string | null = null;
    const coordinator = createNotificationNavigationCoordinator({
      getIdentityId: () => identityId,
      getScope: () => (identityId ? { ...SCOPE_A, identityId } : null),
      webviewPort: port,
      registry,
      isContainerReady: () => true,
      navigateToInbox: vi.fn(),
      navigateToAiSection: vi.fn(() => true),
      now: () => NOW,
    });

    // Click before identity is restored -> staged.
    const staged = await coordinator.handleClick({
      businessId: 'notif-1',
      identityId: SCOPE_A.identityId,
    });
    expect(staged).toEqual({ outcome: 'staged', reason: 'awaiting-identity' });
    expect(coordinator.getState().hasPendingClick).toBe(true);
    expect(port.navigateToThread).not.toHaveBeenCalled();

    // Matching identity restored -> consumes automatically without requiring a second tap.
    identityId = SCOPE_A.identityId;
    const resumed = await coordinator.handleIdentityChange(identityId);
    expect(resumed).toEqual({
      outcome: 'navigated',
      url: 'http://192.168.1.20:4001/env-a/thread-42',
      reused: true,
    });
    expect(coordinator.getState().hasPendingClick).toBe(false);

    // Reset to unresolved, click for account-1, then resolve account-2 -> discarded.
    coordinator.reset();
    identityId = null;
    await coordinator.handleClick({ businessId: 'notif-1', identityId: SCOPE_A.identityId });
    identityId = 'IdentityId_account-2';
    const mismatch = await coordinator.handleIdentityChange(identityId);
    expect(mismatch).toEqual({ outcome: 'cancelled', reason: 'identity-mismatch' });
    expect(port.navigateToThread).toHaveBeenCalledTimes(1);
  });

  it('respects leave guards, waits for container ready, and consumes staged targets after reconnect', async () => {
    const { port, setSnapshot } = createPort({
      ...CONNECTED_SNAPSHOT,
      error: {
        reason: 'network-unreachable',
        message: 'offline',
        retryable: true,
        requiresRescan: false,
      },
    });
    const registry = createT3ApprovalNotificationTargetRegistry({ now: () => NOW });
    registry.register(TARGET_A);
    const notices: string[] = [];
    let allowLeave = false;
    const coordinator = createNotificationNavigationCoordinator({
      getIdentityId: () => SCOPE_A.identityId,
      getScope: () => SCOPE_A,
      webviewPort: port,
      registry,
      navigateToInbox: vi.fn(),
      navigateToAiSection: vi.fn(() => allowLeave),
      notify: (code) => notices.push(code),
      now: () => NOW,
    });

    // Leave guard declines -> cancelled, never calls navigateToThread.
    expect(
      await coordinator.handleClick({ businessId: 'notif-1', identityId: SCOPE_A.identityId }),
    ).toEqual({ outcome: 'cancelled', reason: 'leave-declined' });
    expect(port.navigateToThread).not.toHaveBeenCalled();

    // Allow leave while offline -> staged awaiting reconnect.
    allowLeave = true;
    expect(
      await coordinator.handleClick({ businessId: 'notif-1', identityId: SCOPE_A.identityId }),
    ).toEqual({ outcome: 'staged', reason: 'awaiting-reconnect' });
    expect(notices).toEqual(['reconnecting']);

    // Reconnect while container is not ready yet -> still waiting.
    setSnapshot(CONNECTED_SNAPSHOT);
    expect(await coordinator.handleSnapshot(CONNECTED_SNAPSHOT)).toBeNull();

    // Container becomes ready -> consumes pending target immediately.
    const outcome = await coordinator.setContainerReady(true);
    expect(outcome).toEqual({
      outcome: 'navigated',
      url: 'http://192.168.1.20:4001/env-a/thread-42',
      reused: true,
    });
    expect(coordinator.getState().hasPendingTarget).toBe(false);
  });

  it('notifies and falls back explicitly on expiry, binding mismatch, or unpaired/revoked state', async () => {
    const { port, setSnapshot } = createPort();
    const registry = createT3ApprovalNotificationTargetRegistry({ now: () => NOW });
    const notices: string[] = [];
    const navigateToInbox = vi.fn();
    const navigateToAiSection = vi.fn(() => true);
    let nowMs = NOW;
    const coordinator = createNotificationNavigationCoordinator({
      getIdentityId: () => SCOPE_A.identityId,
      getScope: () => SCOPE_A,
      webviewPort: port,
      registry,
      isContainerReady: () => true,
      navigateToInbox,
      navigateToAiSection,
      notify: (code) => notices.push(code),
      now: () => nowMs,
    });

    // Binding mismatch (different grantId).
    registry.register({ ...TARGET_A, notificationId: 'notif-mismatch', grantId: 'grant-old' });
    expect(
      await coordinator.handleClick({
        businessId: 'notif-mismatch',
        identityId: SCOPE_A.identityId,
      }),
    ).toEqual({ outcome: 'fallback-inbox', reason: 'binding-mismatch' });
    expect(notices.at(-1)).toBe('binding-mismatch');

    // Unpaired / revoked falls back to pairing guide with notice.
    registry.register(TARGET_A);
    setSnapshot({ ...CONNECTED_SNAPSHOT, state: 'revoked', session: null });
    expect(
      await coordinator.handleClick({ businessId: 'notif-1', identityId: SCOPE_A.identityId }),
    ).toEqual({ outcome: 'fallback-pairing', reason: 'session-unrecoverable' });
    expect(notices.at(-1)).toBe('unpaired');
    expect(navigateToAiSection).toHaveBeenCalledTimes(1);

    // Expired target falls back to inbox with notice.
    setSnapshot(CONNECTED_SNAPSHOT);
    registry.register({ ...TARGET_A, notificationId: 'notif-exp', expiresAt: FUTURE });
    nowMs = Date.parse(FUTURE) + 1000;
    expect(
      await coordinator.handleClick({ businessId: 'notif-exp', identityId: SCOPE_A.identityId }),
    ).toEqual({ outcome: 'fallback-inbox', reason: 'expired' });
    expect(notices.at(-1)).toBe('expired');
    expect(PAST).not.toBe(FUTURE);
  });

  it('cancels staged targets on account switch', async () => {
    const { port } = createPort();
    const registry = createT3ApprovalNotificationTargetRegistry({ now: () => NOW });
    registry.register(TARGET_A);
    let identityId: string | null = SCOPE_A.identityId;
    const coordinator = createNotificationNavigationCoordinator({
      getIdentityId: () => identityId,
      getScope: () => (identityId ? { ...SCOPE_A, identityId } : null),
      webviewPort: port,
      registry,
      isContainerReady: () => false,
      navigateToInbox: vi.fn(),
      navigateToAiSection: vi.fn(() => true),
      now: () => NOW,
    });

    expect(
      await coordinator.handleClick({ businessId: 'notif-1', identityId: SCOPE_A.identityId }),
    ).toEqual({ outcome: 'staged', reason: 'awaiting-container' });
    expect(coordinator.getState().hasPendingTarget).toBe(true);

    identityId = 'IdentityId_account-2';
    expect(await coordinator.handleIdentityChange(identityId)).toEqual({
      outcome: 'cancelled',
      reason: 'identity-switched',
    });
    expect(coordinator.getState().hasPendingTarget).toBe(false);
    expect(await coordinator.setContainerReady(true)).toBeNull();
    expect(port.navigateToThread).not.toHaveBeenCalled();
  });
});
