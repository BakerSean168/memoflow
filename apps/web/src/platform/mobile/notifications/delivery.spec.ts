import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import type { NotificationPreference } from '@memoflow/notification/mobile';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { composeNotification } from '../offline/compose-notification';
import { boundIdentity } from '../offline/offline-context';
import { buildDeliveryDedupKey, createMobileNotificationDeliverer } from './delivery';
import type { NativeNotificationBridge, NativeNotificationPermissionSnapshot } from './native';
import {
  createMemoryDeviceRequestStore,
  createNotificationPermissionController,
} from './permission';
import { createMobileNotificationPresentation } from './presentation';

const ID_A = 'IdentityId_550e8400-e29b-41d4-a716-446655440003';
const ID_B = 'IdentityId_550e8400-e29b-41d4-a716-446655440004';
const NOW = 1_700_000_010_000;
const timeContext = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
const userTimeContextPort = { getUserTimeContext: async () => timeContext };

function snapshot(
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

function createFakeBridge(initial: NativeNotificationPermissionSnapshot = snapshot()) {
  let current = initial;
  const bridge: NativeNotificationBridge = {
    checkPermission: vi.fn(async () => current),
    requestPermission: vi.fn(async () => current),
    show: vi.fn(async () => ({ notificationId: 42 })),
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

function makeNotification(overrides: Record<string, unknown> = {}) {
  return {
    id: '550e8400-e29b-41d4-a716-446655440011',
    identityId: ID_A,
    workflowKey: 'task.due',
    title: 'Task due',
    content: 'Finish E3-b implementation',
    isRead: false,
    readAt: null,
    createdAt: new Date(NOW),
    ...overrides,
  } as never;
}

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    deliveryId: 'delivery-1',
    idempotencyKey: 'idem-1',
    identityId: ID_A,
    ...overrides,
  };
}

describe('mobile notification deliverer (#1690 E3-b)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls native bridge when permission is granted and deduplicates retries by identity+notification+delivery', async () => {
    const { bridge } = createFakeBridge(snapshot());
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });
    const deliverer = createMobileNotificationDeliverer({
      bridge,
      permissionController,
      presentation,
      getIdentityId: () => ID_A,
      now: () => NOW,
      bootCutoffMs: NOW,
    });

    const first = await deliverer.deliver(
      makeNotification(),
      { channelType: 'InApp', recipient: ID_A },
      makeContext(),
    );
    expect(first).toBeUndefined();
    expect(bridge.show).toHaveBeenCalledTimes(1);
    expect(bridge.show).toHaveBeenCalledWith({
      businessId: '550e8400-e29b-41d4-a716-446655440011',
      identityId: ID_A,
      title: 'Task due',
      body: 'Finish E3-b implementation',
    });
    expect(presentation.port.getBanner().current).toBeNull();

    // Retry of the exact same delivery never re-presents.
    const retry = await deliverer.deliver(
      makeNotification(),
      { channelType: 'InApp', recipient: ID_A },
      makeContext(),
    );
    expect(retry).toEqual({ status: 'suppressed', reason: 'duplicate-delivery' });
    expect(bridge.show).toHaveBeenCalledTimes(1);
    expect(buildDeliveryDedupKey(ID_A, '550e8400-e29b-41d4-a716-446655440011', 'delivery-1')).toBe(
      `${ID_A}\u0000550e8400-e29b-41d4-a716-446655440011\u0000delivery-1`,
    );

    presentation.dispose();
  });

  it.each([
    {
      label: 'denied',
      snap: snapshot({ runtimePermissionGranted: false, canRequestRuntimePermission: false }),
      expectedReason: 'permission-denied',
      hasBridge: true,
    },
    {
      label: 'blocked',
      snap: snapshot({ notificationsEnabled: false, channelEnabled: false }),
      expectedReason: 'system-blocked',
      hasBridge: true,
    },
    {
      label: 'unavailable',
      snap: snapshot({ supported: false }),
      expectedReason: 'native-unavailable',
      hasBridge: false,
    },
  ])(
    'degrades $label state to in-app reminder without calling requestPermission or reporting native success',
    async ({ snap, expectedReason, hasBridge }) => {
      const { bridge } = createFakeBridge(snap);
      const permissionController = createNotificationPermissionController({
        bridge: hasBridge ? bridge : undefined,
        store: createMemoryDeviceRequestStore(true),
      });
      const presentation = createMobileNotificationPresentation({
        permissionController,
        getIdentityId: () => ID_A,
        initialForeground: true,
      });
      const deliverer = createMobileNotificationDeliverer({
        bridge: hasBridge ? bridge : undefined,
        permissionController,
        presentation,
        getIdentityId: () => ID_A,
        now: () => NOW,
        bootCutoffMs: NOW,
      });

      const result = await deliverer.deliver(
        makeNotification(),
        { channelType: 'InApp', recipient: ID_A },
        makeContext(),
      );
      expect(result).toEqual({ status: 'suppressed', reason: expectedReason });
      expect(bridge.requestPermission).not.toHaveBeenCalled();
      expect(bridge.show).not.toHaveBeenCalled();
      expect(presentation.port.getBanner().current).toMatchObject({
        kind: 'single',
        notificationId: '550e8400-e29b-41d4-a716-446655440011',
        title: 'Task due',
        body: 'Finish E3-b implementation',
      });

      presentation.dispose();
    },
  );

  it('suppresses historical unread and already-read notifications on startup', async () => {
    const { bridge } = createFakeBridge(snapshot());
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });
    const deliverer = createMobileNotificationDeliverer({
      bridge,
      permissionController,
      presentation,
      getIdentityId: () => ID_A,
      now: () => NOW,
      bootCutoffMs: NOW,
    });

    const historical = await deliverer.deliver(
      makeNotification({ id: 'old-1', createdAt: new Date(NOW - 60_000) }),
      { channelType: 'InApp', recipient: ID_A },
      makeContext({ deliveryId: 'delivery-old' }),
    );
    expect(historical).toEqual({ status: 'suppressed', reason: 'historical-unread' });

    const read = await deliverer.deliver(
      makeNotification({ id: 'read-1', isRead: true, readAt: NOW }),
      { channelType: 'InApp', recipient: ID_A },
      makeContext({ deliveryId: 'delivery-read' }),
    );
    expect(read).toEqual({ status: 'suppressed', reason: 'already-read' });

    expect(bridge.show).not.toHaveBeenCalled();
    expect(presentation.port.getBanner().current).toBeNull();
    presentation.dispose();
  });

  it('respects user preferences, quiet hours (DND) and account switch mid-flight', async () => {
    const { bridge } = createFakeBridge(snapshot());
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    let currentIdentity: string | null = ID_A;
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => currentIdentity,
      initialForeground: true,
    });

    let prefStub: Partial<NotificationPreference> | null = {
      quietHours: { isActiveAt: () => true } as never,
      getGlobalChannel: () => true,
      getWorkflowChannelOverride: () => undefined,
    };
    const preferenceRepository = {
      findByIdentityId: vi.fn(async () => prefStub as NotificationPreference | null),
    };
    const deliverer = createMobileNotificationDeliverer({
      bridge,
      permissionController,
      presentation,
      preferenceRepository: preferenceRepository as never,
      getIdentityId: () => currentIdentity,
      now: () => NOW,
      bootCutoffMs: NOW,
    });

    // Quiet hours active suppresses delivery.
    expect(
      await deliverer.deliver(
        makeNotification(),
        { channelType: 'InApp', recipient: ID_A },
        makeContext({ deliveryId: 'd-dnd' }),
      ),
    ).toEqual({ status: 'suppressed', reason: 'dnd-active' });

    // Global Desktop preference disabled suppresses delivery.
    prefStub = {
      quietHours: null,
      getGlobalChannel: (channel) => channel !== 'Desktop',
      getWorkflowChannelOverride: () => undefined,
    };
    expect(
      await deliverer.deliver(
        makeNotification(),
        { channelType: 'InApp', recipient: ID_A },
        makeContext({ deliveryId: 'd-pref' }),
      ),
    ).toEqual({ status: 'suppressed', reason: 'preference-disabled' });

    // Account switch while checking permission drops stale callback.
    prefStub = null;
    vi.mocked(bridge.checkPermission).mockImplementationOnce(async () => {
      currentIdentity = ID_B;
      return snapshot();
    });
    expect(
      await deliverer.deliver(
        makeNotification(),
        { channelType: 'InApp', recipient: ID_A },
        makeContext({ deliveryId: 'd-switch' }),
      ),
    ).toEqual({ status: 'suppressed', reason: 'stale-identity' });
    expect(bridge.show).not.toHaveBeenCalled();

    presentation.dispose();
  });

  it('sanitizes native show exceptions, degrades to in-app and does not leak raw error details', async () => {
    const { bridge } = createFakeBridge(snapshot());
    vi.mocked(bridge.show).mockRejectedValueOnce(
      new Error('Android RemoteException token=secret-token https://evil.test/leak'),
    );
    const warnings: Array<{ message: string; detail: { code: string } }> = [];
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });
    const deliverer = createMobileNotificationDeliverer({
      bridge,
      permissionController,
      presentation,
      getIdentityId: () => ID_A,
      now: () => NOW,
      bootCutoffMs: NOW,
      onWarn: (message, detail) => warnings.push({ message, detail }),
    });

    const result = await deliverer.deliver(
      makeNotification(),
      { channelType: 'InApp', recipient: ID_A },
      makeContext({ deliveryId: 'd-err' }),
    );
    expect(result).toEqual({ status: 'suppressed', reason: 'native-show-failed' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.detail.code).toBe('native-notification-error');
    expect(JSON.stringify(warnings)).not.toContain('secret-token');
    expect(JSON.stringify(warnings)).not.toContain('https://evil.test');
    expect(presentation.port.getBanner().current).toMatchObject({
      kind: 'single',
      notificationId: '550e8400-e29b-41d4-a716-446655440011',
    });

    presentation.dispose();
  });

  it('records skipped receipt on denial without creating a second notification fact in SQLite', async () => {
    const fixture = createPowerSyncSqliteFixture();
    const { bridge } = createFakeBridge(
      snapshot({ runtimePermissionGranted: false, canRequestRuntimePermission: false }),
    );
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });
    const createdAtIso = new Date(NOW).toISOString();
    fixture.sql
      .prepare(
        `INSERT INTO notifications (
          id, identity_id, type, category, workflow_key, topic, idempotency_key,
          title, content, importance, urgency, metadata, actions, navigation_intent,
          is_read, read_at, version, created_at, updated_at, deleted_at, archived_at
        ) VALUES (?, ?, 'Info', 'Task', 'task.due', 'task', 'idem-fact-1',
          'Reminder', 'Check task', 'Moderate', 'Medium', NULL, NULL, NULL,
          0, NULL, 1, ?, ?, NULL, NULL)`,
      )
      .run('550e8400-e29b-41d4-a716-446655440099', ID_A, createdAtIso, createdAtIso);

    const notification = await composeNotification(
      fixture.db,
      userTimeContextPort,
      boundIdentity(ID_A, () => ID_A),
      vi.fn(),
      {
        startWorker: false,
        createDeliverer: ({ preferenceRepository }) =>
          createMobileNotificationDeliverer({
            bridge,
            permissionController,
            presentation,
            preferenceRepository,
            getIdentityId: () => ID_A,
            now: () => NOW,
            bootCutoffMs: NOW,
          }),
      },
    );
    onTestFinished(() => {
      notification.dispose();
      presentation.dispose();
      fixture.close();
    });

    // Ensure the dispatch table exists and seed one pending outbox entry.
    await notification.tick();
    const canonicalSource = 'notification';
    const occurrenceKey = 'occ-1';
    const canonicalKey = `v1:${ID_A.length}:${ID_A}:${canonicalSource.length}:${canonicalSource}:${occurrenceKey.length}:${occurrenceKey}`;
    fixture.sql
      .prepare(
        `INSERT INTO notification_dispatch_outbox (
          id, identity_id, notification_id, source, occurrence_key, channel,
          payload_json, idempotency_key, status, attempt, fencing_token,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'InApp', ?, ?, 'pending', 0, 0, ?, ?)`,
      )
      .run(
        'outbox-denied-1',
        ID_A,
        '550e8400-e29b-41d4-a716-446655440099',
        canonicalSource,
        occurrenceKey,
        JSON.stringify({
          notificationId: '550e8400-e29b-41d4-a716-446655440099',
          title: 'Reminder',
          content: 'Check task',
        }),
        canonicalKey,
        createdAtIso,
        createdAtIso,
      );

    await notification.tick();

    const factCount = fixture.sql.prepare('SELECT COUNT(*) AS count FROM notifications').get() as {
      count: number;
    };
    expect(factCount.count).toBe(1);

    const outboxRow = fixture.sql
      .prepare('SELECT status FROM notification_dispatch_outbox WHERE id = ?')
      .get('outbox-denied-1') as { status: string };
    expect(outboxRow.status).toBe('skipped');
    expect(presentation.port.getBanner().current).toMatchObject({
      kind: 'single',
      notificationId: '550e8400-e29b-41d4-a716-446655440099',
    });
    expect(bridge.show).not.toHaveBeenCalled();
  });

  it('registers approval targets only when the trusted notification carries a structured t3-approval target', async () => {
    const { bridge } = createFakeBridge(snapshot());
    const permissionController = createNotificationPermissionController({
      bridge,
      store: createMemoryDeviceRequestStore(true),
    });
    const presentation = createMobileNotificationPresentation({
      permissionController,
      getIdentityId: () => ID_A,
      initialForeground: true,
    });
    const register = vi.fn();
    const deliverer = createMobileNotificationDeliverer({
      bridge,
      permissionController,
      presentation,
      approvalTargetRegistry: { register },
      getIdentityId: () => ID_A,
      now: () => NOW,
      bootCutoffMs: NOW,
    });

    // Ordinary notification registers nothing even if text mentions a thread path.
    await deliverer.deliver(
      makeNotification({
        id: 'notif-ordinary',
        title: 'Check /env-a/thread-9',
        content: 'Approval req-99',
      }),
      { channelType: 'InApp', recipient: ID_A },
      makeContext({ deliveryId: 'delivery-ord' }),
    );
    expect(register).not.toHaveBeenCalled();

    // Trusted notification carrying structured metadata.data registers the mapping.
    await deliverer.deliver(
      makeNotification({
        id: 'notif-approval-1',
        metadata: {
          icon: null,
          image: null,
          color: null,
          sound: null,
          badge: null,
          data: {
            kind: 't3-approval',
            environmentId: 'env-a',
            threadId: 'thread-42',
            requestId: 'req-99',
            grantId: 'grant-a',
          },
        },
      }),
      { channelType: 'InApp', recipient: ID_A },
      makeContext({ deliveryId: 'delivery-app' }),
    );
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith({
      kind: 't3-approval',
      notificationId: 'notif-approval-1',
      identityId: ID_A,
      environmentId: 'env-a',
      threadId: 'thread-42',
      requestId: 'req-99',
      grantId: 'grant-a',
    });
  });
});
