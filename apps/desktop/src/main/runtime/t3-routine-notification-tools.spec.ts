import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionLocalRepository } from '@memoflow/ai';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import {
  createRoutineConfigurationQueryService,
  createInMemoryRoutineRuntimeContextStore,
} from '@memoflow/routine/routine-runtime';
import { createRoutinePowerSyncRepositories } from '@memoflow/routine';
import type { NotificationInboxPort } from '@memoflow/notification';
import {
  createT3RoutineNotificationTools,
  routineNotificationToolNames,
  routineNotificationToolScopes,
  type T3RoutineNotificationCaller,
} from './t3-routine-notification-tools';

const identityId = 'IdentityId_00000000-0000-4000-8000-000000000001';
const routineId = '5b5d8a2b-9934-4be8-8e07-3f62ed122e15';
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  cleanups.splice(0).forEach((close) => close());
});

const notificationFact = {
  id: 'notification-1',
  workflowKey: 'routine',
  topic: 'routine',
  title: 'Review',
  content: 'body',
  type: 'Info',
  category: 'System',
  importance: 'Moderate',
  urgency: 'Low',
  isRead: false,
  readAt: null,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  version: 1,
  relatedEntityType: null,
  relatedEntityId: null,
};
const preferences = {
  globalChannels: {},
  workflowOverrides: {},
  quietHours: null,
  version: 1,
  updatedAt: 1,
};

function notificationInbox(): NotificationInboxPort {
  return {
    createNotification: vi.fn(async () => ({ ok: true, data: notificationFact })),
    listNotifications: vi.fn(async () => ({ ok: true, data: { items: [], total: 0 } })),
    getNotification: vi.fn(async () => ({ ok: true, data: notificationFact })),
    getUnreadCount: vi.fn(async () => ({ ok: true, data: { count: 3 } })),
    getPreferences: vi.fn(async () => ({ ok: true, data: preferences })),
    markAsRead: vi.fn(async () => ({
      ok: true,
      data: { ...notificationFact, isRead: true, readAt: 2 },
    })),
    markAsUnread: vi.fn(async () => ({ ok: true, data: notificationFact })),
    updatePreferences: vi.fn(async () => ({ ok: true, data: preferences })),
  } as unknown as NotificationInboxPort;
}

function fixture(overrides: Partial<Parameters<typeof createT3RoutineNotificationTools>[0]> = {}) {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const repositories = createRoutinePowerSyncRepositories(db);
  const routineQuery = createRoutineConfigurationQueryService({
    occurrenceTruthStore: repositories.routineOccurrenceTruthStore,
    routineProfileStore: repositories.routineProfileStore,
    routinePreferencesStore: repositories.routinePreferencesStore,
    runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
    temporaryOverrideStore: repositories.routineTemporaryOverrideStore,
    localRuntimeAvailable: true,
  });
  const ask = vi.fn(async () => 'allow' as const);
  const isActive = vi.fn(() => true);
  const caller: T3RoutineNotificationCaller = {
    agentId: 'provider-1',
    threadId: 'thread-1',
    runId: 'run-1',
    signal: new AbortController().signal,
    ask,
  };
  const tools = createT3RoutineNotificationTools({
    db,
    identityId,
    isActive,
    routineQuery,
    notifications: notificationInbox(),
    ...overrides,
  });
  return { ...tools, db, sql, ask, isActive, caller, routineQuery };
}

describe('T3 routine/notification tools', () => {
  it('publishes only routine_* and notification_* names backed by their owner ports', () => {
    const { definitions } = fixture();
    const names = definitions.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...routineNotificationToolNames]));
    expect(names.every((name) => /^(routine|notification)_/.test(name))).toBe(true);
    const readOnly = definitions.filter((tool) => tool.readOnly).map((tool) => tool.name);
    expect(readOnly).toEqual(
      expect.arrayContaining([
        'routine_get',
        'routine_list',
        'routine_upcoming',
        'notification_get',
        'notification_list',
        'notification_unread_count',
        'notification_preferences_get',
      ]),
    );
    expect(definitions.find((tool) => tool.name === 'routine_create')).toMatchObject({
      readOnly: false,
    });
    expect(definitions.find((tool) => tool.name === 'notification_mark_read')).toMatchObject({
      readOnly: false,
    });
  });

  it('removes routine and notification tools when their owner ports are absent', () => {
    expect(fixture({ routineQuery: undefined, notifications: undefined }).definitions).toEqual([]);
    const notificationsOnly = fixture({ routineQuery: undefined }).definitions.map((t) => t.name);
    expect(notificationsOnly).not.toContain('routine_list');
    expect(notificationsOnly).not.toContain('routine_create');
    expect(notificationsOnly).toContain('notification_list');
    const routineOnly = fixture({ notifications: undefined }).definitions.map((t) => t.name);
    expect(routineOnly).not.toContain('notification_list');
    expect(routineOnly).not.toContain('notification_mark_read');
    expect(routineOnly).toContain('routine_get');
    expect(routineOnly).toContain('routine_create');
  });

  it('reads owned routine definitions and upcoming occurrences through the query owner', async () => {
    const { invoke, caller, sql } = fixture();
    sql
      .prepare(
        `INSERT INTO routine_definitions(id, identity_id, name, description, enabled, trigger_json, version, created_at, updated_at)
         VALUES (?, ?, 'Review', NULL, 1, NULL, 1, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z')`,
      )
      .run(routineId, identityId);
    await expect(invoke('routine_get', { id: routineId }, caller)).resolves.toMatchObject({
      routine: { id: routineId, name: 'Review' },
    });
    await expect(invoke('routine_get', { id: `${routineId}x` }, caller)).rejects.toThrow(
      'VALIDATION_ERROR',
    );
    await expect(invoke('routine_list', {}, caller)).resolves.toMatchObject({
      items: [{ id: routineId }],
      hasMore: false,
    });
  });

  it('creates an owned routine through the write owner with the canonical receipt contract', async () => {
    const { invoke, caller, sql, ask } = fixture();
    const startDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const receipt = await invoke(
      'routine_create',
      {
        idempotencyKey: 'routine-create-1',
        name: 'Review',
        trigger: {
          type: 'WallClock',
          localTime: '09:00',
          timeZone: 'Asia/Shanghai',
          startDate,
        },
      },
      caller,
    );
    expect(receipt).toMatchObject({
      receiptId: expect.stringMatching(/^[a-f0-9]{64}$/),
      result: { routine: { name: 'Review', version: 1 }, scheduledFor: expect.any(Number) },
    });
    expect(ask).toHaveBeenCalledWith('routine.create');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM routine_definitions').get()).toMatchObject({
      n: 1,
    });
    await expect(
      invoke('routine_delete', { idempotencyKey: 'r-1', routineId, expectedVersion: 1 }, caller),
    ).rejects.toThrow('NOT_FOUND');
  });

  it('reads notifications and gates on notification.read', async () => {
    const inbox = notificationInbox();
    const { invoke, caller, db } = fixture({ notifications: inbox });
    await expect(invoke('notification_unread_count', {}, caller)).resolves.toEqual({ count: 3 });
    await expect(invoke('notification_list', {}, caller)).resolves.toMatchObject({ items: [] });
    await expect(invoke('notification_preferences_get', {}, caller)).resolves.toMatchObject({
      version: 1,
    });
    expect(inbox.getUnreadCount).toHaveBeenCalledWith(identityId);
    await new PermissionLocalRepository(db).saveRule(identityId, {
      id: 'deny-notification',
      agentId: caller.agentId,
      object: 'notification',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('notification_unread_count', {}, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
  });

  it('marks a notification read through the inbox owner and its canonical receipt', async () => {
    const inbox = notificationInbox();
    const { invoke, caller, ask } = fixture({ notifications: inbox });
    await expect(
      invoke('notification_mark_read', { id: 'notification-1' }, caller),
    ).resolves.toEqual({ id: 'notification-1', isRead: true, readAt: 2, version: 1, updatedAt: 1 });
    expect(inbox.markAsRead).toHaveBeenCalledWith('notification-1', identityId);
    expect(ask).toHaveBeenCalledWith('notification.update');
  });

  it('rejects unknown tools, identity input and inactive profiles before owner calls', async () => {
    const { invoke, caller, isActive } = fixture();
    await expect(
      invoke('routine_get', { id: routineId, identityId: 'other' }, caller),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(invoke('goal_get', { id: routineId }, caller)).rejects.toThrow('FORBIDDEN');
    isActive.mockReturnValue(false);
    await expect(invoke('routine_list', {}, caller)).rejects.toThrow('FORBIDDEN');
  });

  it('declares the routine and notification scope vocabulary, including write scopes', () => {
    expect([...routineNotificationToolScopes].sort()).toEqual([
      'notifications:read',
      'notifications:write',
      'routines:read',
      'routines:write',
    ]);
  });
});
