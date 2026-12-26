import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeNotificationBridge, NativeNotificationPermissionSnapshot } from './native';
import {
  createMemoryDeviceRequestStore,
  createNotificationPermissionController,
} from './permission';
import {
  createMobileNotificationPresentation,
  MOBILE_NOTIFICATION_AUTO_DISMISS_MS,
  sanitizeNotificationError,
} from './presentation';

const ID_A = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const ID_B = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';

function snapshot(
  overrides: Partial<NativeNotificationPermissionSnapshot> = {},
): NativeNotificationPermissionSnapshot {
  return {
    supported: true,
    runtimePermissionRequired: true,
    runtimePermissionGranted: false,
    canRequestRuntimePermission: true,
    notificationsEnabled: false,
    channelEnabled: true,
    ...overrides,
  };
}

function createFakeBridge(initial: NativeNotificationPermissionSnapshot = snapshot()) {
  let current = initial;
  const bridge: NativeNotificationBridge = {
    checkPermission: vi.fn(async () => current),
    requestPermission: vi.fn(async () => current),
    show: vi.fn(async () => ({ notificationId: 1 })),
    cancel: vi.fn(async () => undefined),
    cancelAllForIdentity: vi.fn(async () => undefined),
    openNotificationSettings: vi.fn(async () => true),
    subscribe: vi.fn(() => () => undefined),
  };
  return {
    bridge,
    setSnapshot(next: NativeNotificationPermissionSnapshot) {
      current = next;
    },
  };
}

describe('mobile notification presentation (#1690 E3-b)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a single banner, auto-dismisses after ~5s and merges rapid notifications into a summary', () => {
    const { bridge } = createFakeBridge();
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(false),
    });
    const onOpenNotification = vi.fn();
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      onOpenNotification,
      initialForeground: true,
    });

    expect(
      presentation.showInApp({
        dedupKey: 'k1',
        identityId: ID_A,
        notificationId: 'NotificationId_1',
        title: 'Task\ndue',
        body: 'Finish report\u0000soon',
      }),
    ).toBe('presented');

    expect(presentation.port.getBanner().current).toEqual({
      kind: 'single',
      key: 'k1',
      notificationId: 'NotificationId_1',
      title: 'Task due',
      body: 'Finish report soon',
    });

    // Duplicate dedup key is ignored.
    expect(
      presentation.showInApp({
        dedupKey: 'k1',
        identityId: ID_A,
        notificationId: 'NotificationId_1',
        title: 'Task due',
        body: 'Finish report soon',
      }),
    ).toBe('duplicate');

    // Second notification merges into a summary banner.
    expect(
      presentation.showInApp({
        dedupKey: 'k2',
        identityId: ID_A,
        notificationId: 'NotificationId_2',
        title: 'Second',
        body: 'Second body',
      }),
    ).toBe('presented');
    expect(presentation.port.getBanner().current).toMatchObject({
      kind: 'summary',
      count: 2,
    });

    // Auto-dismiss after 5 seconds clears the banner without opening or mutating read state.
    vi.advanceTimersByTime(MOBILE_NOTIFICATION_AUTO_DISMISS_MS);
    expect(presentation.port.getBanner().current).toBeNull();
    expect(onOpenNotification).not.toHaveBeenCalled();

    presentation.dispose();
  });

  it('queues background reminders and shows one summary on foreground resume', () => {
    const { bridge } = createFakeBridge();
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: false,
    });

    expect(
      presentation.showInApp({
        dedupKey: 'bg-1',
        identityId: ID_A,
        notificationId: 'NotificationId_1',
        title: 'One',
        body: 'Body 1',
      }),
    ).toBe('queued');
    expect(
      presentation.showInApp({
        dedupKey: 'bg-2',
        identityId: ID_A,
        notificationId: 'NotificationId_2',
        title: 'Two',
        body: 'Body 2',
      }),
    ).toBe('queued');
    expect(presentation.port.getBanner().current).toBeNull();

    // Resuming foreground shows ONE summary banner and clears the queue.
    presentation.setForeground(true);
    expect(presentation.port.getBanner().current).toMatchObject({
      kind: 'summary',
      count: 2,
    });

    presentation.port.dismissBanner();
    expect(presentation.port.getBanner().current).toBeNull();

    // Returning to background and resuming with no new reminders does not re-show.
    presentation.setForeground(false);
    presentation.setForeground(true);
    expect(presentation.port.getBanner().current).toBeNull();

    presentation.dispose();
  });

  it('shows immediate prompt on first denial and never re-requests native permission dialog', async () => {
    const { bridge, setSnapshot } = createFakeBridge(snapshot());
    vi.mocked(bridge.requestPermission).mockImplementation(async () => {
      const denied = snapshot({
        runtimePermissionGranted: false,
        canRequestRuntimePermission: false,
      });
      setSnapshot(denied);
      return denied;
    });

    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(false),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });

    const first = await presentation.port.checkPermission();
    expect(first.state).toBe('prompt');

    const denied = await presentation.port.requestPermission();
    expect(denied.state).toBe('denied');
    expect(bridge.requestPermission).toHaveBeenCalledTimes(1);
    expect(presentation.port.getBanner().current).toEqual({
      kind: 'permission-denied',
      key: 'permission-denied',
    });

    // Clicking the denied banner's settings CTA opens system settings and dismisses.
    presentation.port.onBannerClick({ kind: 'permission-denied', key: 'permission-denied' });
    expect(bridge.openNotificationSettings).toHaveBeenCalledTimes(1);
    expect(presentation.port.getBanner().current).toBeNull();

    // Subsequent explicit requestPermission never calls native requestPermission again.
    await presentation.port.requestPermission();
    expect(bridge.requestPermission).toHaveBeenCalledTimes(1);

    presentation.dispose();
  });

  it('handles click, account switch invalidation and dispose cleanup', () => {
    const { bridge } = createFakeBridge();
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    let currentIdentity: string | null = ID_A;
    const onOpenNotification = vi.fn();
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => currentIdentity,
      onOpenNotification,
      initialForeground: true,
    });

    presentation.showInApp({
      dedupKey: 'click-1',
      identityId: ID_A,
      notificationId: 'NotificationId_1',
      title: 'Click me',
      body: 'Open inbox',
    });
    const banner = presentation.port.getBanner().current!;
    presentation.port.onBannerClick(banner);
    expect(onOpenNotification).toHaveBeenCalledWith({
      businessId: 'NotificationId_1',
      identityId: ID_A,
    });
    expect(presentation.port.getBanner().current).toBeNull();

    // Switch identity: old banner, background queue and stale native clicks are dropped.
    presentation.showInApp({
      dedupKey: 'stale-1',
      identityId: ID_A,
      notificationId: 'NotificationId_2',
      title: 'Old account',
      body: 'Should disappear',
    });
    expect(presentation.port.getBanner().current).not.toBeNull();

    currentIdentity = ID_B;
    presentation.syncIdentity();
    expect(presentation.port.getBanner().current).toBeNull();
    expect(
      presentation.handleNativeClick({
        businessId: 'NotificationId_2',
        identityId: ID_A,
      }),
    ).toBe(false);
    expect(
      presentation.showInApp({
        dedupKey: 'stale-2',
        identityId: ID_A,
        notificationId: 'NotificationId_3',
        title: 'Stale',
        body: 'Ignored',
      }),
    ).toBe('stale');

    // Dispose clears active timers and ignores future calls.
    presentation.showInApp({
      dedupKey: 'dispose-1',
      identityId: ID_B,
      notificationId: 'NotificationId_4',
      title: 'Before dispose',
      body: 'Body',
    });
    presentation.dispose();
    expect(presentation.port.getBanner().current).toBeNull();
    expect(
      presentation.showInApp({
        dedupKey: 'dispose-2',
        identityId: ID_B,
        notificationId: 'NotificationId_5',
        title: 'After dispose',
        body: 'Ignored',
      }),
    ).toBe('stale');
    vi.advanceTimersByTime(MOBILE_NOTIFICATION_AUTO_DISMISS_MS * 2);
    expect(onOpenNotification).toHaveBeenCalledTimes(1);
  });

  it('sanitizes native exceptions without exposing messages, tokens or URLs', () => {
    const raw = new Error(
      'SecurityException token=super-secret https://internal.example/api?auth=xyz',
    );
    const sanitized = sanitizeNotificationError(raw);
    expect(sanitized).toBe('native-notification-error');
    expect(sanitized).not.toContain('super-secret');
    expect(sanitized).not.toContain('https://');
    expect(sanitized).not.toContain('SecurityException');
  });

  it('stages cold-start native clicks while identity is unresolved, flushes on match, and discards on mismatch', () => {
    const { bridge } = createFakeBridge();
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    let currentIdentity: string | null = null;
    const onOpenNotification = vi.fn();
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => currentIdentity,
      onOpenNotification,
      initialForeground: true,
    });

    // Cold start: identity not restored yet -> stage without invoking callback yet.
    expect(
      presentation.handleNativeClick({
        businessId: 'NotificationId_cold-1',
        identityId: ID_A,
      }),
    ).toBe(true);
    expect(onOpenNotification).not.toHaveBeenCalled();

    // Matching identity restored -> dispatch once and clear.
    currentIdentity = ID_A;
    presentation.syncIdentity();
    expect(onOpenNotification).toHaveBeenCalledTimes(1);
    expect(onOpenNotification).toHaveBeenCalledWith({
      businessId: 'NotificationId_cold-1',
      identityId: ID_A,
    });

    // Subsequent sync does not replay the consumed click.
    presentation.syncIdentity(ID_A);
    expect(onOpenNotification).toHaveBeenCalledTimes(1);

    // Cold start with mismatching resolved identity -> discarded silently.
    currentIdentity = null;
    presentation.syncIdentity();
    expect(
      presentation.handleNativeClick({
        businessId: 'NotificationId_cold-2',
        identityId: ID_A,
      }),
    ).toBe(true);
    currentIdentity = ID_B;
    presentation.syncIdentity();
    expect(onOpenNotification).toHaveBeenCalledTimes(1);

    // Confirmed mismatch when identity is already active -> returns false immediately.
    expect(
      presentation.handleNativeClick({
        businessId: 'NotificationId_mismatch',
        identityId: ID_A,
      }),
    ).toBe(false);
    expect(onOpenNotification).toHaveBeenCalledTimes(1);

    presentation.dispose();
  });
});
