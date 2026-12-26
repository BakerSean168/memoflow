import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeNotification } from './compose-notification';
import { boundIdentity } from './offline-context';
import { createOfflineService } from './offline-service';
import type { MobileTaskOfflineRuntime } from './runtime';
import type { WebRuntime } from '../runtime';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440003';
const other = 'IdentityId_550e8400-e29b-41d4-a716-446655440004';
const baseTime = 1_700_000_000_000;
const timeContext = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
const userTimeContextPort = {
  getUserTimeContext: async () => timeContext,
};
const notificationActions = JSON.stringify([
  {
    actionKey: 'open',
    labelKey: 'Open',
    kind: 'navigate',
    destination: { route: '/tasks' },
  },
]);

function iso(offsetMs: number) {
  return new Date(baseTime + offsetMs).toISOString();
}

function seedNotification(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    id: string;
    identityId: string;
    title: string;
    createdAtOffset?: number;
    readAtOffset?: number | null;
    actions?: string | null;
  },
) {
  const createdAt = iso(input.createdAtOffset ?? 0);
  sql
    .prepare(
      `INSERT INTO notifications (
        id, identity_id, type, category, workflow_key, topic, idempotency_key,
        title, content, importance, urgency, metadata, actions, navigation_intent,
        is_read, read_at, version, created_at, updated_at, deleted_at, archived_at
      ) VALUES (?, ?, 'Info', 'Task', 'task.due', 'task', ?, ?, ?, 'Moderate', 'Medium',
        NULL, ?, NULL, ?, ?, 1, ?, ?, NULL, NULL)`,
    )
    .run(
      input.id,
      input.identityId,
      `idempotency:${input.id}`,
      input.title,
      `${input.title} content`,
      input.actions ?? null,
      input.readAtOffset == null ? 0 : 1,
      input.readAtOffset == null ? null : iso(input.readAtOffset),
      createdAt,
      createdAt,
    );
}

async function setup() {
  const fixture = createPowerSyncSqliteFixture();
  let identity = owner;
  const sync = vi.fn();
  const notification = await composeNotification(
    fixture.db,
    userTimeContextPort,
    boundIdentity(owner, () => identity),
    sync,
  );
  onTestFinished(() => {
    notification.dispose();
    fixture.close();
  });
  const loadHttp = vi.fn(async () => notification.client);
  const client = createOfflineService(loadHttp, () => notification.client);
  return {
    client,
    sql: fixture.sql,
    sync,
    loadHttp,
    setIdentity: (id: string) => {
      identity = id;
    },
  };
}

function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

it('lists seeded notifications and reports unread count without HTTP', async () => {
  const { client, sql, sync, loadHttp } = await setup();
  seedNotification(sql, {
    id: '550e8400-e29b-41d4-a716-446655440011',
    identityId: owner,
    title: 'First',
  });
  seedNotification(sql, {
    id: '550e8400-e29b-41d4-a716-446655440012',
    identityId: owner,
    title: 'Second',
    createdAtOffset: 1_000,
  });
  const listed = data(await client.findNotifications({ page: 1, limit: 20 }));
  expect(listed.notifications.map((item) => item.id)).toEqual([
    '550e8400-e29b-41d4-a716-446655440012',
    '550e8400-e29b-41d4-a716-446655440011',
  ]);
  expect(listed.total).toBe(2);
  expect(listed.notifications[0]).toMatchObject({ title: 'Second', isRead: false });
  expect(data(await client.getUnreadCount())).toEqual({ count: 2 });
  expect(
    data(await client.findNotificationById('550e8400-e29b-41d4-a716-446655440011')),
  ).toMatchObject({
    id: '550e8400-e29b-41d4-a716-446655440011',
    title: 'First',
  });
  expect(sync).not.toHaveBeenCalled();
  expect(loadHttp).not.toHaveBeenCalled();
});

it('updates local read state, actions and preferences', async () => {
  const { client, sql, sync, loadHttp } = await setup();
  seedNotification(sql, {
    id: '550e8400-e29b-41d4-a716-446655440013',
    identityId: owner,
    title: 'Actionable',
    actions: notificationActions,
  });
  const read = data(await client.markAsRead('550e8400-e29b-41d4-a716-446655440013'));
  expect(read).toMatchObject({ id: '550e8400-e29b-41d4-a716-446655440013', isRead: true });
  expect(data(await client.getUnreadCount())).toEqual({ count: 0 });

  const action = data(
    await client.executeAction({
      notificationId: '550e8400-e29b-41d4-a716-446655440013',
      actionKey: 'open',
    }),
  );
  expect(action.action).toMatchObject({ actionKey: 'open', kind: 'navigate' });
  expect(action.interaction).toMatchObject({
    notificationId: '550e8400-e29b-41d4-a716-446655440013',
    actionKey: 'open',
    outcome: 'accepted',
  });
  const interaction = sql
    .prepare('SELECT outcome, action_key FROM notification_interactions WHERE notification_id = ?')
    .get('550e8400-e29b-41d4-a716-446655440013') as
    | { outcome: string; action_key: string }
    | undefined;
  expect(interaction).toEqual({ outcome: 'accepted', action_key: 'open' });

  const updated = data(await client.updatePreferences({ globalChannels: { InApp: false } }));
  expect(updated.globalChannels.InApp).toBe(false);
  expect(data(await client.getPreferences())).toMatchObject({ globalChannels: { InApp: false } });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('rejects empty or mismatched identities and isolates identity rows', async () => {
  const { client, sql, setIdentity, sync, loadHttp } = await setup();
  seedNotification(sql, {
    id: '550e8400-e29b-41d4-a716-446655440014',
    identityId: owner,
    title: 'Owner',
  });
  seedNotification(sql, {
    id: '550e8400-e29b-41d4-a716-446655440015',
    identityId: other,
    title: 'Other',
  });
  expect(data(await client.findNotifications()).notifications.map((item) => item.id)).toEqual([
    '550e8400-e29b-41d4-a716-446655440014',
  ]);
  for (const identity of ['', other]) {
    setIdentity(identity);
    expect(await client.findNotifications()).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.findNotificationById('550e8400-e29b-41d4-a716-446655440014')).toMatchObject(
      {
        ok: false,
        error: { code: 'UNAUTHORIZED' },
      },
    );
    expect(await client.getUnreadCount()).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.markAsRead('550e8400-e29b-41d4-a716-446655440014')).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.updatePreferences({ globalChannels: { InApp: true } })).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
  }
  expect(sync).not.toHaveBeenCalled();
  expect(loadHttp).not.toHaveBeenCalled();
});

it('invalidates notification when notification tables change', async () => {
  const fixture = createPowerSyncSqliteFixture();
  seedNotification(fixture.sql, {
    id: '550e8400-e29b-41d4-a716-446655440016',
    identityId: owner,
    title: 'Watched',
  });
  const invalidate = vi.fn(async () => undefined);
  const watchListeners: Array<{ sql: string; emit(): void }> = [];
  let runtime: MobileTaskOfflineRuntime | null = null;
  const emitAll = () => {
    for (const listener of watchListeners) listener.emit();
  };

  class FakePowerSyncDatabase {
    async init() {}
    async execute(sql: string, parameters?: unknown[]) {
      return fixture.db.execute(sql, parameters);
    }
    async getAll<T>(sql: string, parameters?: unknown[]) {
      return fixture.db.getAll<T>(sql, parameters);
    }
    async getOptional<T>(sql: string, parameters?: unknown[]) {
      return fixture.db.getOptional<T>(sql, parameters);
    }
    async get<T>(sql: string, parameters?: unknown[]) {
      return fixture.db.get<T>(sql, parameters);
    }
    async writeTransaction<T>(callback: (tx: IElectronDatabaseTransaction) => Promise<T>) {
      const result = await fixture.db.writeTransaction(callback);
      emitAll();
      return result;
    }
    watch(sql: string, _parameters?: unknown[], options?: { signal?: AbortSignal }) {
      const queue: Array<{ rows: { _array: never[] } }> = [];
      let wake: (() => void) | null = null;
      const emit = () => {
        queue.push({ rows: { _array: [] } });
        wake?.();
        wake = null;
      };
      watchListeners.push({ sql, emit });
      const signal = options?.signal;
      signal?.addEventListener(
        'abort',
        () => {
          wake?.();
          wake = null;
        },
        { once: true },
      );
      return (async function* () {
        yield { rows: { _array: [] } };
        while (!signal?.aborted) {
          if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          if (signal?.aborted) break;
          while (queue.length > 0) yield queue.shift()!;
        }
      })();
    }
    async connect() {}
    async disconnect() {}
    async close() {}
  }

  const webRuntime: WebRuntime = {
    mode: 'bundled',
    apiBaseUrl: 'https://test.local/api/v1',
    authBaseUrl: 'https://test.local',
    withCredentials: false,
    getToken: () => null,
    persistToken: async () => undefined,
    selection: { kind: 'official', baseUrl: 'https://test.local' },
    serverInfo: null,
    configureServer: async () => undefined,
  };

  vi.resetModules();
  vi.doMock('../../server-state', () => ({
    getWebServerStateRuntime: () => ({ dispatcher: { invalidate } }),
  }));
  vi.doMock('@memoflow/powersync-schema', () => ({
    PowerSyncAppSchema: { tables: [] },
    POWERSYNC_VERSION_GUARDED_TABLES: [],
  }));
  vi.doMock('@memoflow/task/mobile', () => ({
    createTaskModule: () => ({
      start: async () => undefined,
      dispose: async () => undefined,
    }),
    createTaskPowerSyncRepositories: () => ({
      taskPlanRepository: {},
      taskOccurrenceRepository: {},
      taskWriteTransactionRunner: {},
    }),
    createTaskRuntimeContribution: () => ({}),
  }));
  vi.doMock('./offline-task-client', () => ({ createOfflineTaskClient: () => ({}) }));
  vi.doMock('./compose-goal', () => ({ composeGoal: async () => undefined }));
  vi.doMock('./db-filename', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./db-filename')>()),
    mobileDatabaseFilename: async () => ':memory:',
  }));
  vi.doMock('@powersync/capacitor', () => ({ PowerSyncDatabase: FakePowerSyncDatabase }));

  try {
    const { initMobileTaskOffline } = await import('./runtime');
    runtime = await initMobileTaskOffline({
      runtime: webRuntime,
      getIdentityId: () => owner,
    });
    expect(runtime?.notificationClient).toBeDefined();
    expect(watchListeners.some((listener) => listener.sql.includes('FROM notifications'))).toBe(
      true,
    );
    invalidate.mockClear();
    await runtime!.notificationClient!.markAsRead('550e8400-e29b-41d4-a716-446655440016');
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        target: 'notification',
        identityScope: owner,
        source: 'powersync',
      }),
    );
  } finally {
    await runtime?.shutdown();
    fixture.close();
  }
});
