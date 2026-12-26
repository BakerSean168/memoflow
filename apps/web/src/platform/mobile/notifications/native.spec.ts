import { describe, expect, it, vi } from 'vitest';
import {
  createCapacitorNotificationBridge,
  isValidNotificationBody,
  isValidNotificationIdentifier,
  isValidNotificationTitle,
  MOBILE_NOTIFICATION_CHANNEL_ID,
  MOBILE_NOTIFICATION_CLICK_EVENT,
  normalizeNotificationShowInput,
  parseNotificationClickPayload,
  resolveNativeNotificationBridgeFromCapacitor,
  stableNotificationId,
  type CapacitorMobileNotificationPluginProxy,
  type NotificationClickPayload,
  type NativeNotificationPermissionSnapshot,
} from './native';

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

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createFakeProxy() {
  const nativeListeners = new Map<string, (event: unknown) => void>();
  const remove = vi.fn();
  const proxy = {
    checkPermission: vi.fn(async () => snapshot({ runtimePermissionGranted: true })),
    requestPermission: vi.fn(async () => snapshot({ runtimePermissionGranted: true })),
    show: vi.fn(async () => ({ notificationId: 1 })),
    cancel: vi.fn(async () => undefined),
    cancelAllForIdentity: vi.fn(async () => undefined),
    openNotificationSettings: vi.fn(async () => ({ opened: true })),
    addListener: vi.fn((name: string, listener: (event: unknown) => void) => {
      nativeListeners.set(name, listener);
      return Promise.resolve({ remove });
    }),
    removeAllListeners: vi.fn(async () => undefined),
  } satisfies CapacitorMobileNotificationPluginProxy;
  return { proxy, nativeListeners, remove };
}

describe('notification identifiers and payload validation', () => {
  it('accepts bounded ASCII identifiers and rejects URLs, routes, tokens and spaces', () => {
    expect(isValidNotificationIdentifier('NotificationId_abc-123.4')).toBe(true);
    expect(isValidNotificationIdentifier('IdentityId_550e8400-e29b-41d4-a716-446655440003')).toBe(
      true,
    );
    for (const invalid of [
      '',
      'has space',
      'https://example.test/notification',
      '/tasks',
      'memoflow://pair?code=secret',
      'token=abc',
      'javascript:alert(1)',
      'x'.repeat(129),
      null,
      42,
    ]) {
      expect(isValidNotificationIdentifier(invalid)).toBe(false);
    }
  });

  it('validates title and body bounds and control characters', () => {
    expect(isValidNotificationTitle('Task due')).toBe(true);
    expect(isValidNotificationTitle('')).toBe(false);
    expect(isValidNotificationTitle('   ')).toBe(false);
    expect(isValidNotificationTitle('line\nbreak')).toBe(false);
    expect(isValidNotificationTitle('x'.repeat(257))).toBe(false);
    expect(isValidNotificationBody('Line one\nLine two')).toBe(true);
    expect(isValidNotificationBody('bad\u0000body')).toBe(false);
    expect(isValidNotificationBody('x'.repeat(1025))).toBe(false);
  });

  it('rejects invalid show payloads before reaching the native plugin', () => {
    expect(() =>
      normalizeNotificationShowInput({
        businessId: 'NotificationId_1',
        identityId: 'https://evil.test/?token=x',
        title: 'Title',
        body: 'Body',
      }),
    ).toThrow(/identifier/u);
    expect(() =>
      normalizeNotificationShowInput({
        businessId: 'NotificationId_1',
        identityId: 'IdentityId_1',
        title: 'Bad\u0007title',
        body: 'Body',
      }),
    ).toThrow(/text/u);
  });
});

describe('stable notification ids', () => {
  it('derives deterministic positive 31-bit ids matching the Android plugin vectors', () => {
    expect(
      stableNotificationId(
        'IdentityId_550e8400-e29b-41d4-a716-446655440003',
        'NotificationId_abc123',
      ),
    ).toBe(221871452);
    expect(
      stableNotificationId(
        'IdentityId_550e8400-e29b-41d4-a716-446655440003',
        'NotificationId_abc124',
      ),
    ).toBe(205093833);
    expect(
      stableNotificationId(
        'IdentityId_550e8400-e29b-41d4-a716-446655440004',
        'NotificationId_abc123',
      ),
    ).toBe(757231641);
  });

  it('is stable for repeated delivery and isolated per identity and business id', () => {
    const first = stableNotificationId('IdentityId_a', 'NotificationId_1');
    const repeated = stableNotificationId('IdentityId_a', 'NotificationId_1');
    expect(repeated).toBe(first);
    expect(stableNotificationId('IdentityId_b', 'NotificationId_1')).not.toBe(first);
    expect(stableNotificationId('IdentityId_a', 'NotificationId_2')).not.toBe(first);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(0x7fffffff);
  });

  it('rejects invalid inputs', () => {
    expect(() => stableNotificationId('', 'NotificationId_1')).toThrow(/identifier/u);
    expect(() => stableNotificationId('IdentityId_a', 'https://evil.test')).toThrow(/identifier/u);
  });
});

describe('Capacitor notification bridge', () => {
  it('resolves the plugin only when every required method is present', () => {
    const { proxy } = createFakeProxy();
    expect(
      resolveNativeNotificationBridgeFromCapacitor({ Plugins: { MobileNotification: proxy } }),
    ).toBeDefined();
    expect(
      resolveNativeNotificationBridgeFromCapacitor({ Plugins: { MobileNotification: {} } }),
    ).toBeUndefined();
    expect(resolveNativeNotificationBridgeFromCapacitor(undefined)).toBeUndefined();
  });

  it('normalizes permission snapshots from the native plugin', async () => {
    const { proxy } = createFakeProxy();
    proxy.checkPermission.mockResolvedValue({
      supported: true,
      runtimePermissionRequired: true,
      runtimePermissionGranted: false,
      canRequestRuntimePermission: true,
      notificationsEnabled: false,
      channelEnabled: true,
    });
    const bridge = createCapacitorNotificationBridge(proxy)!;
    await expect(bridge.checkPermission()).resolves.toEqual(snapshot());
  });

  it('shows notifications with only fixed fields and a stable id', async () => {
    const { proxy } = createFakeProxy();
    const bridge = createCapacitorNotificationBridge(proxy)!;
    const input = {
      businessId: 'NotificationId_abc123',
      identityId: 'IdentityId_550e8400-e29b-41d4-a716-446655440003',
      title: ' Task due ', // trimmed before native
      body: ' Body text ',
      // Extra fields must never be forwarded to the click payload.
      token: 'secret-token',
      url: 'https://evil.test/hook',
      route: '/tasks',
    } as unknown as Parameters<typeof bridge.show>[0];
    const result = await bridge.show(input);
    expect(proxy.show).toHaveBeenCalledTimes(1);
    expect(proxy.show).toHaveBeenCalledWith({
      businessId: 'NotificationId_abc123',
      identityId: 'IdentityId_550e8400-e29b-41d4-a716-446655440003',
      title: 'Task due',
      body: 'Body text',
    });
    expect(result.notificationId).toBe(
      stableNotificationId(
        'IdentityId_550e8400-e29b-41d4-a716-446655440003',
        'NotificationId_abc123',
      ),
    );
    expect(MOBILE_NOTIFICATION_CHANNEL_ID).toBe('memoflow_notifications');
  });

  it('validates the complete alarm batch before replacing native plans', async () => {
    const { proxy } = createFakeProxy();
    const replaceScheduled = vi.fn();
    const bridge = createCapacitorNotificationBridge({ ...proxy, replaceScheduled })!;
    const item = { at: 12345, businessId: 'item', title: 'MemoFlow', body: 'Task' };
    const batch = { identityId: 'account', reminders: [item] };
    await expect(
      bridge.replaceScheduled!({ ...batch, reminders: [item, { ...item, at: NaN }] }),
    ).rejects.toThrow();
    expect(replaceScheduled).not.toHaveBeenCalled();
    await bridge.replaceScheduled!(batch);
    expect(replaceScheduled).toHaveBeenCalledWith(batch);
  });

  it('routes cancel, cancelAllForIdentity and openNotificationSettings through the proxy', async () => {
    const { proxy } = createFakeProxy();
    const bridge = createCapacitorNotificationBridge(proxy)!;
    await bridge.cancel({ businessId: 'NotificationId_1', identityId: 'IdentityId_1' });
    expect(proxy.cancel).toHaveBeenCalledWith({
      businessId: 'NotificationId_1',
      identityId: 'IdentityId_1',
    });
    await bridge.cancelAllForIdentity({ identityId: 'IdentityId_1' });
    expect(proxy.cancelAllForIdentity).toHaveBeenCalledWith({ identityId: 'IdentityId_1' });
    await expect(bridge.openNotificationSettings()).resolves.toBe(true);
    expect(proxy.openNotificationSettings).toHaveBeenCalledTimes(1);
    await expect(
      bridge.cancel({ businessId: 'https://evil.test', identityId: 'IdentityId_1' }),
    ).rejects.toThrow(/identifier/u);
    await expect(bridge.cancelAllForIdentity({ identityId: 'IdentityId/1' })).rejects.toThrow(
      /identifier/u,
    );
  });

  it('delivers only sanitized businessId and identityId click payloads', async () => {
    const { proxy, nativeListeners, remove } = createFakeProxy();
    const bridge = createCapacitorNotificationBridge(proxy)!;
    const received: NotificationClickPayload[] = [];
    const unsubscribe = bridge.subscribe((payload) => received.push(payload));
    await nextTick();
    expect([...nativeListeners.keys()]).toEqual([MOBILE_NOTIFICATION_CLICK_EVENT]);

    nativeListeners.get(MOBILE_NOTIFICATION_CLICK_EVENT)?.({
      businessId: 'NotificationId_1',
      identityId: 'IdentityId_1',
      token: 'secret-token',
      url: 'https://evil.test/secret',
      route: '/tasks',
    });
    expect(received).toEqual([{ businessId: 'NotificationId_1', identityId: 'IdentityId_1' }]);

    // Invalid payloads (URL-like id, missing identity) are dropped entirely.
    nativeListeners.get(MOBILE_NOTIFICATION_CLICK_EVENT)?.({
      businessId: 'https://evil.test',
      identityId: 'IdentityId_1',
    });
    nativeListeners.get(MOBILE_NOTIFICATION_CLICK_EVENT)?.({ businessId: 'NotificationId_1' });
    expect(received).toHaveLength(1);
    expect(parseNotificationClickPayload({ businessId: 'a/b', identityId: 'c' })).toBeNull();

    unsubscribe();
    await nextTick();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(proxy.removeAllListeners).toHaveBeenCalledTimes(1);
  });
});
