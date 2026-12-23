import { describe, expect, it, vi } from 'vitest';
import type {
  NativeNotificationBridge,
  NativeNotificationCancelAllInput,
  NativeNotificationCancelInput,
  NativeNotificationPermissionSnapshot,
  NativeNotificationShowInput,
  NativeNotificationShowResult,
  NotificationClickPayload,
} from './native';
import {
  createLocalStorageDeviceRequestStore,
  createMemoryDeviceRequestStore,
  createNotificationPermissionController,
  deriveNotificationPermissionState,
  NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY,
  type DeviceNotificationRequestStore,
  type KeyValueStorage,
  type NotificationLifecycleTrigger,
  type NotificationPermissionChange,
} from './permission';

function promptSnapshot(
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

function grantedSnapshot(
  overrides: Partial<NativeNotificationPermissionSnapshot> = {},
): NativeNotificationPermissionSnapshot {
  return {
    supported: true,
    runtimePermissionRequired: true,
    runtimePermissionGranted: true,
    canRequestRuntimePermission: false,
    notificationsEnabled: true,
    channelEnabled: true,
    ...overrides,
  };
}

function deniedSnapshot(
  overrides: Partial<NativeNotificationPermissionSnapshot> = {},
): NativeNotificationPermissionSnapshot {
  return promptSnapshot({
    runtimePermissionRequired: true,
    runtimePermissionGranted: false,
    canRequestRuntimePermission: false,
    notificationsEnabled: false,
    ...overrides,
  });
}

class FakeNotificationBridge implements NativeNotificationBridge {
  snapshot: NativeNotificationPermissionSnapshot;
  requestResult: NativeNotificationPermissionSnapshot | undefined;
  requestGate: Promise<void> | undefined;
  openSettingsResult = true;
  readonly calls = {
    check: 0,
    request: 0,
    show: 0,
    cancel: 0,
    cancelAll: 0,
    openSettings: 0,
  };

  constructor(snapshot: NativeNotificationPermissionSnapshot) {
    this.snapshot = snapshot;
  }

  async checkPermission(): Promise<NativeNotificationPermissionSnapshot> {
    this.calls.check += 1;
    return { ...this.snapshot };
  }

  async requestPermission(): Promise<NativeNotificationPermissionSnapshot> {
    this.calls.request += 1;
    if (this.requestGate) await this.requestGate;
    const result = this.requestResult ?? this.snapshot;
    this.snapshot = { ...result };
    return { ...result };
  }

  async show(_input: NativeNotificationShowInput): Promise<NativeNotificationShowResult> {
    this.calls.show += 1;
    return { notificationId: 1 };
  }

  async cancel(_input: NativeNotificationCancelInput): Promise<void> {
    this.calls.cancel += 1;
  }

  async cancelAllForIdentity(_input: NativeNotificationCancelAllInput): Promise<void> {
    this.calls.cancelAll += 1;
  }

  async openNotificationSettings(): Promise<boolean> {
    this.calls.openSettings += 1;
    return this.openSettingsResult;
  }

  subscribe(_listener: (payload: NotificationClickPayload) => void): () => void {
    return () => undefined;
  }
}

function createStorageMap(): KeyValueStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe('permission state derivation', () => {
  it('maps raw native facts to prompt, granted, denied, blocked and unavailable', () => {
    expect(deriveNotificationPermissionState(undefined, false)).toBe('unavailable');
    expect(deriveNotificationPermissionState(promptSnapshot({ supported: false }), false)).toBe(
      'unavailable',
    );
    expect(deriveNotificationPermissionState(promptSnapshot(), false)).toBe('prompt');
    expect(deriveNotificationPermissionState(promptSnapshot(), true)).toBe('denied');
    expect(deriveNotificationPermissionState(deniedSnapshot(), false)).toBe('denied');
    expect(deriveNotificationPermissionState(grantedSnapshot(), false)).toBe('granted');
    expect(
      deriveNotificationPermissionState(grantedSnapshot({ notificationsEnabled: false }), false),
    ).toBe('blocked');
    expect(
      deriveNotificationPermissionState(grantedSnapshot({ channelEnabled: false }), false),
    ).toBe('blocked');
  });

  it('treats pre-Android-13 devices as permission-granted and checks system switches', () => {
    const legacy = grantedSnapshot({
      runtimePermissionRequired: false,
      runtimePermissionGranted: false,
      canRequestRuntimePermission: false,
    });
    expect(deriveNotificationPermissionState(legacy, false)).toBe('granted');
    expect(deriveNotificationPermissionState(legacy, true)).toBe('granted');
    expect(
      deriveNotificationPermissionState({ ...legacy, notificationsEnabled: false }, false),
    ).toBe('blocked');
    expect(deriveNotificationPermissionState({ ...legacy, channelEnabled: false }, false)).toBe(
      'blocked',
    );
  });
});

describe('explicit enable flow', () => {
  it('requests system permission only once on the first explicit enable', async () => {
    const bridge = new FakeNotificationBridge(promptSnapshot());
    bridge.requestResult = grantedSnapshot();
    const store = createMemoryDeviceRequestStore();
    const controller = createNotificationPermissionController({ bridge, store });

    const initial = await controller.check();
    expect(initial.state).toBe('prompt');
    expect(initial.canRequest).toBe(true);
    expect(bridge.calls.request).toBe(0);

    const after = await controller.requestEnable();
    expect(after.state).toBe('granted');
    expect(bridge.calls.request).toBe(1);
    expect(store.hasRequested()).toBe(true);

    await controller.requestEnable();
    expect(bridge.calls.request).toBe(1);
  });

  it('coalesces concurrent explicit enable taps into one native request', async () => {
    const bridge = new FakeNotificationBridge(promptSnapshot());
    bridge.requestResult = grantedSnapshot();
    let release!: () => void;
    bridge.requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = createMemoryDeviceRequestStore();
    const controller = createNotificationPermissionController({ bridge, store });

    const first = controller.requestEnable();
    const second = controller.requestEnable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.calls.request).toBe(1);
    release();
    const [firstReport, secondReport] = await Promise.all([first, second]);
    expect(firstReport.state).toBe('granted');
    expect(secondReport.state).toBe('granted');
    expect(bridge.calls.request).toBe(1);
  });

  it('never re-requests after denial across restart, account switch and foreground resume', async () => {
    const storage = createStorageMap();
    const store = createLocalStorageDeviceRequestStore(storage);
    const bridge = new FakeNotificationBridge(promptSnapshot());
    bridge.requestResult = deniedSnapshot();
    const controller = createNotificationPermissionController({ bridge, store });

    const denied = await controller.requestEnable();
    expect(denied.state).toBe('denied');
    expect(denied.canRequest).toBe(false);
    expect(denied.canOpenSettings).toBe(true);
    expect(bridge.calls.request).toBe(1);
    expect(storage.map.get(NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY)).toBe('1');

    // Simulated app restart with the same device-level record.
    const restarted = createNotificationPermissionController({
      bridge,
      store: createLocalStorageDeviceRequestStore(storage),
    });
    expect((await restarted.check()).state).toBe('denied');
    expect((await restarted.requestEnable()).state).toBe('denied');
    expect(bridge.calls.request).toBe(1);

    // Account switch, re-login, first notification, inbox and foreground resume.
    const triggers: NotificationLifecycleTrigger[] = [
      'launch',
      'login',
      'account-switch',
      'first-notification',
      'notification-center',
      'foreground-resume',
    ];
    for (const trigger of triggers) {
      const report = await restarted.handleLifecycleTrigger(trigger);
      expect(report.state).toBe('denied');
      expect(report.canRequest).toBe(false);
    }
    expect(bridge.calls.request).toBe(1);
  });

  it('stores the requested record device-wide rather than per account', async () => {
    const storage = createStorageMap();
    const store = createLocalStorageDeviceRequestStore(storage);
    store.markRequested();
    expect(storage.map.get(NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY)).toBe('1');
    // A fresh store for another account/re-login still sees the same record.
    expect(createLocalStorageDeviceRequestStore(storage).hasRequested()).toBe(true);
    expect(NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY.includes('identity')).toBe(false);
  });

  it('does not request when the state is blocked, unavailable, denied or already granted', async () => {
    const blockedBridge = new FakeNotificationBridge(
      grantedSnapshot({ notificationsEnabled: false }),
    );
    const store = createMemoryDeviceRequestStore();
    const blocked = createNotificationPermissionController({ bridge: blockedBridge, store });
    const blockedReport = await blocked.requestEnable();
    expect(blockedReport.state).toBe('blocked');
    expect(blockedBridge.calls.request).toBe(0);
    expect(blockedReport.canOpenSettings).toBe(true);
    expect(blockedReport.canRequest).toBe(false);

    const grantedBridge = new FakeNotificationBridge(grantedSnapshot());
    const granted = createNotificationPermissionController({
      bridge: grantedBridge,
      store: createMemoryDeviceRequestStore(),
    });
    expect((await granted.requestEnable()).state).toBe('granted');
    expect(grantedBridge.calls.request).toBe(0);

    const unavailable = createNotificationPermissionController({
      bridge: undefined,
      capacitor: undefined,
      store: createMemoryDeviceRequestStore(),
    });
    const unavailableReport = await unavailable.requestEnable();
    expect(unavailableReport.state).toBe('unavailable');
    expect(unavailableReport.canRequest).toBe(false);
    expect(unavailableReport.canOpenSettings).toBe(false);
    expect(unavailableReport.deliveryEnabled).toBe(false);

    const unsupportedBridge = new FakeNotificationBridge(promptSnapshot({ supported: false }));
    const unsupported = createNotificationPermissionController({
      bridge: unsupportedBridge,
      store: createMemoryDeviceRequestStore(),
    });
    expect((await unsupported.requestEnable()).state).toBe('unavailable');
    expect(unsupportedBridge.calls.request).toBe(0);
  });
});

describe('blocked states and settings', () => {
  it('reports blocked with a settings entry when the app switch or channel is off', async () => {
    for (const snapshot of [
      grantedSnapshot({ notificationsEnabled: false }),
      grantedSnapshot({ channelEnabled: false }),
    ]) {
      const bridge = new FakeNotificationBridge(snapshot);
      const controller = createNotificationPermissionController({
        bridge,
        store: createMemoryDeviceRequestStore(),
      });
      const report = await controller.check();
      expect(report.state).toBe('blocked');
      expect(report.canOpenSettings).toBe(true);
      expect(report.canRequest).toBe(false);
      expect(report.notificationsEnabled).toBe(snapshot.notificationsEnabled);
      expect(report.channelEnabled).toBe(snapshot.channelEnabled);
    }
  });

  it('opens system notification settings only on explicit user action', async () => {
    const bridge = new FakeNotificationBridge(grantedSnapshot({ channelEnabled: false }));
    const controller = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(),
    });
    await controller.check();
    expect(bridge.calls.openSettings).toBe(0);
    await expect(controller.openSettings()).resolves.toBe(true);
    expect(bridge.calls.openSettings).toBe(1);
    expect(bridge.calls.request).toBe(0);

    bridge.openSettingsResult = false;
    await expect(controller.openSettings()).resolves.toBe(false);
  });
});

describe('lifecycle and delivery restoration', () => {
  it('never auto-requests on launch, login, account switch, first notification, inbox or resume', async () => {
    const bridge = new FakeNotificationBridge(promptSnapshot());
    const store = createMemoryDeviceRequestStore();
    const controller = createNotificationPermissionController({ bridge, store });
    const triggers: NotificationLifecycleTrigger[] = [
      'launch',
      'login',
      'account-switch',
      'first-notification',
      'notification-center',
      'foreground-resume',
    ];
    for (const trigger of triggers) {
      const report = await controller.handleLifecycleTrigger(trigger);
      expect(report.state).toBe('prompt');
      expect(report.canRequest).toBe(true);
    }
    expect(bridge.calls.request).toBe(0);
    expect(store.hasRequested()).toBe(false);

    await controller.onForegroundResumed();
    expect(bridge.calls.request).toBe(0);
  });

  it('resumes preferred delivery when permission is restored in system settings', async () => {
    const bridge = new FakeNotificationBridge(promptSnapshot());
    bridge.requestResult = deniedSnapshot();
    const store = createMemoryDeviceRequestStore();
    const changes: NotificationPermissionChange[] = [];
    const controller = createNotificationPermissionController({
      bridge,
      store,
      isDeliveryPreferred: () => true,
    });
    controller.subscribe((change) => changes.push(change));

    expect((await controller.requestEnable()).state).toBe('denied');
    bridge.snapshot = grantedSnapshot();
    const restored = await controller.onForegroundResumed();
    expect(restored.state).toBe('granted');
    expect(restored.deliveryEnabled).toBe(true);
    expect(changes.at(-1)).toMatchObject({
      previousState: 'denied',
      deliveryResumed: true,
      report: { state: 'granted', deliveryEnabled: true },
    });
    expect(bridge.calls.request).toBe(1);
  });

  it('does not resume delivery when the user preference disables native delivery', async () => {
    const bridge = new FakeNotificationBridge(grantedSnapshot({ channelEnabled: false }));
    const changes: NotificationPermissionChange[] = [];
    const controller = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(),
      isDeliveryPreferred: () => false,
    });
    controller.subscribe((change) => changes.push(change));
    expect((await controller.check()).state).toBe('blocked');
    bridge.snapshot = grantedSnapshot();
    const restored = await controller.onForegroundResumed();
    expect(restored.state).toBe('granted');
    expect(restored.deliveryEnabled).toBe(false);
    expect(changes.at(-1)?.deliveryResumed).toBe(false);
  });

  it('treats native check failures as unavailable and degrades to in-app reminders only', async () => {
    const bridge = new FakeNotificationBridge(promptSnapshot());
    vi.spyOn(bridge, 'checkPermission').mockRejectedValue(new Error('bridge failure'));
    const controller = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(),
    });
    const report = await controller.check();
    expect(report.state).toBe('unavailable');
    expect(report.deliveryEnabled).toBe(false);
    expect(report.canRequest).toBe(false);
  });
});
