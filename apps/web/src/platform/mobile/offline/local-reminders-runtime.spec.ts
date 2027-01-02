import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createWallClockTrigger } from '@memoflow/routine/mobile';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { createDefaultPreferenceNamespace } from '@memoflow/setting-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type MobileNotificationHost } from '../notifications/delivery';
import type {
  NativeNotificationBridge,
  NativeNotificationPermissionSnapshot,
} from '../notifications/native';
import {
  createMemoryDeviceRequestStore,
  createNotificationPermissionController,
} from '../notifications/permission';
import { createMobileNotificationPresentation } from '../notifications/presentation';
import type { WebRuntime } from '../runtime';
import type { MobileTaskOfflineRuntime } from './runtime';

const OWNER_A = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const OWNER_B = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';
const BASE_TIME = Date.parse('2026-12-26T08:00:00.000Z');
const DUE_TIME = Date.parse('2026-12-26T09:00:00.000Z');

function permissionSnapshot(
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

function createFakeBridge(initial: NativeNotificationPermissionSnapshot = permissionSnapshot()) {
  let current = initial;
  const shown: Array<{ businessId: string; identityId: string; title: string; body: string }> = [];
  const bridge: NativeNotificationBridge = {
    checkPermission: vi.fn(async () => current),
    requestPermission: vi.fn(async () => current),
    show: vi.fn(async (input) => {
      shown.push({
        businessId: input.businessId,
        identityId: input.identityId,
        title: input.title,
        body: input.body,
      });
      return { notificationId: shown.length };
    }),
    cancel: vi.fn(async () => undefined),
    cancelAllForIdentity: vi.fn(async () => undefined),
    openNotificationSettings: vi.fn(async () => true),
    subscribe: vi.fn(() => () => undefined),
  };
  return {
    bridge,
    shown,
    setSnapshot(next: NativeNotificationPermissionSnapshot) {
      current = next;
    },
  };
}

function createHost(getIdentityId: () => string, snapshot?: NativeNotificationPermissionSnapshot) {
  const fake = createFakeBridge(snapshot);
  const permissionController = createNotificationPermissionController({
    bridge: fake.bridge,
    requestStore: createMemoryDeviceRequestStore(),
  });
  const presentation = createMobileNotificationPresentation({
    permissionController,
    getIdentityId,
    initialForeground: true,
  });
  const host: MobileNotificationHost = {
    presentation,
    permissionController,
    bridge: fake.bridge,
  };
  return { host, presentation, permissionController, ...fake };
}

function seedAccount(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  identityId: string,
) {
  sql.prepare(`INSERT OR IGNORE INTO accounts (id, status) VALUES (?, 'Active')`).run(identityId);
}

function localDateAndTime(ms: number): { date: string; time: string } {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

function seedTaskReminder(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    identityId: string;
    taskKey: string;
    title: string;
    dueAtMs: number;
    atMs: number;
    relativeMinutes?: number;
  },
) {
  const taskId = derivePrefixedId('ITaskPlanId', [input.taskKey]);
  const occurrenceId = derivePrefixedId('ITaskOccurrenceId', [input.taskKey]);
  const { date, time } = localDateAndTime(input.dueAtMs);
  const atIso = new Date(input.atMs).toISOString();
  const timing = JSON.stringify({ kind: 'At', time });
  const schedule = JSON.stringify({
    kind: 'OneTime',
    date,
    timing: { kind: 'At', time },
  });
  const reminderConfig = JSON.stringify({
    enabled: true,
    triggers: [
      {
        type: 'Relative',
        absoluteTime: null,
        relativeValue: input.relativeMinutes ?? 0,
        relativeUnit: 'Minutes',
      },
    ],
  });
  sql
    .prepare(
      `INSERT INTO task_plans
        (id, identity_id, name, status, importance, schedule, reminder_config, version, created_at, updated_at)
       VALUES (?, ?, ?, 'Active', 'Moderate', ?, ?, 1, ?, ?)`,
    )
    .run(taskId, input.identityId, input.title, schedule, reminderConfig, atIso, atIso);
  sql
    .prepare(
      `INSERT INTO task_occurrences
        (id, identity_id, plan_id, occurrence_key, schedule_date, schedule_timing, importance_snapshot, status, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Moderate', 'Pending', 1, ?, ?)`,
    )
    .run(
      occurrenceId,
      input.identityId,
      taskId,
      `occ-${input.taskKey}`,
      date,
      timing,
      atIso,
      atIso,
    );
  return { taskId, occurrenceId };
}

function seedGoalReminder(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    identityId: string;
    goalKey: string;
    title: string;
    dueAtMs: number;
    atMs: number;
  },
) {
  const goalId = derivePrefixedId('IGoalId', [input.goalKey]);
  const atIso = new Date(input.atMs).toISOString();
  const reminderConfig = JSON.stringify({
    enabled: true,
    triggers: [{ type: 'AbsoluteAt', value: input.dueAtMs, enabled: true }],
  });
  sql
    .prepare(
      `INSERT INTO goals
        (id, identity_id, name, status, reminder_config, version, created_at, updated_at)
       VALUES (?, ?, ?, 'InProgress', ?, 1, ?, ?)`,
    )
    .run(goalId, input.identityId, input.title, reminderConfig, atIso, atIso);
  return { goalId };
}

function seedRoutineReminder(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    identityId: string;
    routineId: string;
    name: string;
    localTime: string;
    activatedAtMs: number;
  },
) {
  const activatedIso = new Date(input.activatedAtMs).toISOString();
  const trigger = createWallClockTrigger({
    localTime: input.localTime,
    timeZone: 'UTC',
    recurrence: {
      startDate: '2026-12-26',
      frequency: 'daily',
      interval: 1,
      byWeekday: null,
      count: null,
      until: null,
    },
  });
  sql
    .prepare(
      `INSERT INTO routine_definitions
        (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, ?)`,
    )
    .run(
      input.routineId,
      input.identityId,
      input.name,
      `${input.name} desc`,
      JSON.stringify(trigger),
      activatedIso,
      activatedIso,
      activatedIso,
    );
}

function seedOrdinaryNotification(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    id: string;
    identityId: string;
    occurrenceKey: string;
    title: string;
    createdAtMs: number;
  },
) {
  const createdAtIso = new Date(input.createdAtMs).toISOString();
  const idempotencyKey = buildIdempotencyKeyString({
    identityId: input.identityId,
    source: 'notification',
    occurrenceKey: input.occurrenceKey,
  });
  sql
    .prepare(
      `INSERT INTO notifications (
        id, identity_id, type, category, workflow_key, topic, idempotency_key,
        title, content, importance, urgency, metadata, actions, navigation_intent,
        is_read, read_at, version, created_at, updated_at, deleted_at, archived_at
      ) VALUES (?, ?, 'Info', 'System', 'system.notice', 'system', ?, ?, ?, 'Moderate', 'Medium',
        NULL, NULL, NULL, 0, NULL, 1, ?, ?, NULL, NULL)`,
    )
    .run(
      input.id,
      input.identityId,
      idempotencyKey,
      input.title,
      `${input.title} body`,
      createdAtIso,
      createdAtIso,
    );
  sql
    .prepare(
      `INSERT INTO notification_dispatch_outbox (
        id, identity_id, notification_id, source, occurrence_key, channel,
        payload_json, idempotency_key, status, attempt, fencing_token,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'notification', ?, 'InApp', ?, ?, 'pending', 0, 0, ?, ?)`,
    )
    .run(
      `dispatch-${input.occurrenceKey}`,
      input.identityId,
      input.id,
      input.occurrenceKey,
      JSON.stringify({
        notificationId: input.id,
        title: input.title,
        content: `${input.title} body`,
      }),
      idempotencyKey,
      createdAtIso,
      createdAtIso,
    );
  return { idempotencyKey };
}

function makeWebRuntime(): WebRuntime {
  return {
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
}

interface HarnessOptions {
  fixture?: ReturnType<typeof createPowerSyncSqliteFixture>;
  identity?: string;
  initialTime?: number;
  host?: ReturnType<typeof createHost> | null;
  localRemindersEnabled?: boolean;
  failNotificationCompose?: boolean;
  failTaskDispose?: boolean;
  profile?: string;
  initialVisibility?: 'visible' | 'hidden';
}

async function createHarness(options: HarnessOptions = {}) {
  const fixture = options.fixture ?? createPowerSyncSqliteFixture();
  const ownsFixture = !options.fixture;
  let nowMs = options.initialTime ?? BASE_TIME;
  let activeIdentity = options.identity ?? OWNER_A;
  let appStateListener: ((state: { isActive: boolean }) => void) | null = null;
  const host = options.host === undefined ? createHost(() => activeIdentity) : options.host;
  const watchListeners: Array<{ sql: string; emit(): void }> = [];
  const invalidate = vi.fn(async () => undefined);
  const closeSpy = vi.fn(async () => undefined);

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(nowMs);

  const setTime = (next: number) => {
    nowMs = next;
    vi.setSystemTime(next);
  };

  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: options.initialVisibility ?? 'visible',
  });

  vi.stubGlobal('Capacitor', {
    isNativePlatform: () => true,
    Plugins: {
      App: {
        addListener: vi.fn((event: string, listener: (state: { isActive: boolean }) => void) => {
          if (event === 'appStateChange') appStateListener = listener;
          return { remove: vi.fn() };
        }),
      },
    },
  });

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
      const countNotifs = () =>
        (
          fixture.sql.prepare('SELECT COUNT(*) AS count FROM notifications').get() as {
            count: number;
          }
        ).count;
      const before = countNotifs();
      const result = await fixture.db.writeTransaction(callback);
      if (countNotifs() !== before) {
        for (const listener of watchListeners) {
          if (listener.sql.includes('FROM notifications')) listener.emit();
        }
      }
      return result;
    }
    watch(sql: string, _parameters?: unknown[], watchOptions?: { signal?: AbortSignal }) {
      const queue: Array<{ rows: { _array: never[] } }> = [];
      let wake: (() => void) | null = null;
      const emit = () => {
        queue.push({ rows: { _array: [] } });
        wake?.();
        wake = null;
      };
      watchListeners.push({ sql, emit });
      const signal = watchOptions?.signal;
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
    async close() {
      await closeSpy();
    }
  }

  vi.resetModules();
  vi.doMock('../../server-state', () => ({
    getWebServerStateRuntime: () => ({ dispatcher: { invalidate } }),
  }));
  vi.doMock('@memoflow/powersync-schema', () => ({
    PowerSyncAppSchema: { tables: [] },
    POWERSYNC_VERSION_GUARDED_TABLES: [],
  }));
  vi.doMock('./db-filename', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./db-filename')>()),
    mobileDatabaseFilename: async (input: { profile: string; identityId: string }) =>
      `test-${input.profile}-${input.identityId}.sqlite`,
  }));
  vi.doMock('@powersync/capacitor', () => ({
    PowerSyncDatabase: FakePowerSyncDatabase,
  }));

  if (options.failTaskDispose) {
    vi.doMock('@memoflow/task/mobile', async (original) => {
      const actual = await original<typeof import('@memoflow/task/mobile')>();
      return {
        ...actual,
        createTaskModule: (...args: Parameters<typeof actual.createTaskModule>) => {
          const instance = actual.createTaskModule(...args);
          return {
            ...instance,
            async dispose() {
              await instance.dispose();
              throw new Error('task cleanup failed');
            },
          };
        },
      };
    });
  }
  if (options.failNotificationCompose) {
    vi.doMock('./compose-notification', () => ({
      composeNotification: vi.fn(async () => {
        throw new Error('notification boot failure');
      }),
    }));
  }

  let clearHost: (() => void) | null = null;
  if (host) {
    const deliveryMod = await import('../notifications/delivery');
    deliveryMod.setMobileNotificationHost(host.host);
    clearHost = () => deliveryMod.setMobileNotificationHost(null);
  }
  const runtimeMod = await import('./runtime');

  const boot = async (overrides?: {
    identity?: string;
    profile?: string;
    localRemindersEnabled?: boolean;
  }): Promise<MobileTaskOfflineRuntime> => {
    if (overrides?.identity !== undefined) activeIdentity = overrides.identity;
    const rt = await runtimeMod.initMobileTaskOffline({
      runtime: makeWebRuntime(),
      profile: overrides?.profile ?? options.profile ?? 'default',
      getIdentityId: () => activeIdentity,
      localRemindersEnabled: overrides?.localRemindersEnabled ?? options.localRemindersEnabled,
      now: () => nowMs,
    });
    if (!rt) throw new Error('Expected MobileTaskOfflineRuntime to initialize');
    return rt;
  };

  const cleanup = async () => {
    await runtimeMod.shutdownMobileTaskOffline();
    clearHost?.();
    host?.presentation.dispose();
    if (ownsFixture) fixture.close();
  };

  return {
    fixture,
    host,
    invalidate,
    closeSpy,
    runtimeMod,
    boot,
    cleanup,
    setTime,
    getTime: () => nowMs,
    setIdentity: (next: string) => {
      activeIdentity = next;
    },
    setForeground: (isActive: boolean) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: isActive ? 'visible' : 'hidden',
      });
      appStateListener?.({ isActive });
    },
    emitWatch: (sqlIncludes = '') => {
      for (const listener of watchListeners) {
        if (listener.sql.includes(sqlIncludes)) listener.emit();
      }
    },
    notificationRows: () =>
      fixture.sql
        .prepare(
          'SELECT id, identity_id, title, idempotency_key, deleted_at FROM notifications ORDER BY created_at, id',
        )
        .all() as Array<{
        id: string;
        identity_id: string;
        title: string;
        idempotency_key: string;
        deleted_at: string | null;
      }>,
    activeDispatchCount: () =>
      (
        fixture.sql
          .prepare(
            `SELECT COUNT(*) AS count FROM notification_dispatch_outbox WHERE status IN ('pending', 'running', 'retryable')`,
          )
          .get() as { count: number }
      ).count,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock('./compose-notification');
  vi.doUnmock('./db-filename');
  vi.doUnmock('@powersync/capacitor');
  vi.doUnmock('@memoflow/task/mobile');
  vi.doUnmock('@memoflow/powersync-schema');
  vi.doUnmock('../../server-state');
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

async function flushAsync(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe('mobile local reminders runtime wiring (#1689 F5-d)', () => {
  it('uses local regional preferences for Task writes and refreshes all time-dependent reads after changes', async () => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...options,
      timeZone: 'UTC',
    });
    const h = await createHarness({ initialTime: Date.parse('2026-12-26T16:30:00Z') });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      const regional = {
        ...createDefaultPreferenceNamespace('regional'),
        timeZone: 'Asia/Tokyo',
        weekStartsOn: 0,
      };
      h.fixture.sql
        .prepare(
          "INSERT INTO user_preference_records (id, identity_id, namespace, payload, revision, created_at, updated_at) VALUES (?, ?, 'regional', ?, 1, ?, ?)",
        )
        .run(
          'pref',
          OWNER_A,
          JSON.stringify(regional),
          '2026-12-26T00:00:00Z',
          '2026-12-26T00:00:00Z',
        );
      const runtime = await h.boot();
      const request = {
        name: 'Tokyo tomorrow',
        schedule: { kind: 'OneTime', date: '2026-12-27', timing: { kind: 'At', time: '09:00' } },
        importance: 'Moderate',
      } as const;
      const first = await runtime.taskClient.createPlan(request as never);
      expect(first.ok && first.data.todayOccurrenceCreated).toBe(true);
      await flushAsync();
      h.invalidate.mockClear();
      h.fixture.sql
        .prepare(
          'UPDATE user_preference_records SET payload = ?, revision = revision + 1 WHERE id = ?',
        )
        .run(JSON.stringify({ ...regional, timeZone: 'UTC' }), 'pref');
      h.emitWatch('FROM user_preference_records');
      await flushAsync();
      for (const target of [
        'task-plan',
        'task-occurrence',
        'goal-home',
        'routine-upcoming',
        'schedule-calendar',
        'notification',
      ]) {
        expect(h.invalidate).toHaveBeenCalledWith(
          expect.objectContaining({ target, identityScope: OWNER_A }),
        );
      }
      const second = await runtime.taskClient.createPlan({
        ...request,
        name: 'UTC tomorrow',
      } as never);
      expect(second.ok && second.data.todayOccurrenceCreated).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('closes the database exactly once when module disposal fails', async () => {
    const h = await createHarness({ failTaskDispose: true });
    try {
      const runtime = await h.boot();
      await expect(runtime.shutdown()).rejects.toThrow('Mobile offline cleanup failed');
      expect(h.closeSpy).toHaveBeenCalledTimes(1);
      await expect(runtime.shutdown()).rejects.toThrow('Mobile offline cleanup failed');
      expect(h.closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await h.cleanup();
    }
  });
  it('hands off future alarms on background and revokes them on resume and logout', async () => {
    const host = createHost(() => OWNER_A);
    const replace = vi.fn(async () => undefined);
    host.bridge.replaceScheduled = replace;
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true, host });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'alarm',
        title: 'Private task',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });
      seedGoalReminder(h.fixture.sql, {
        identityId: OWNER_A,
        goalKey: 'goal',
        title: 'Private goal',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });
      seedRoutineReminder(h.fixture.sql, {
        identityId: OWNER_A,
        routineId: 'routine',
        name: 'Private routine',
        localTime: '09:00',
        activatedAtMs: BASE_TIME,
      });
      const runtime = await h.boot();
      h.fixture.sql
        .prepare(
          "INSERT INTO schedules (id, identity_id, range_kind, timed_start) VALUES (?, ?, 'Timed', ?)",
        )
        .run('entry', OWNER_A, new Date(DUE_TIME).toISOString());
      expect(await runtime.scheduleReminders!.setEnabled('entry', true)).toBe(true);
      expect(replace).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reminders: [expect.objectContaining({ body: '日程开始', at: DUE_TIME })],
        }),
      );
      replace.mockRejectedValueOnce(new Error('Alarm service unavailable'));
      expect(await runtime.scheduleReminders!.setEnabled('entry', false)).toBe(false);
      expect(runtime.scheduleReminders!.enabled('entry')).toBe(true);
      expect(await runtime.scheduleReminders!.setEnabled('entry', false)).toBe(true);
      h.setForeground(false);
      await flushAsync(8);
      expect(replace).toHaveBeenLastCalledWith({
        identityId: expect.stringMatching(/^ReminderScope_/),
        reminders: expect.arrayContaining([
          expect.objectContaining({ body: '任务提醒', at: DUE_TIME }),
          expect.objectContaining({ body: '目标提醒', at: DUE_TIME }),
          expect.objectContaining({ body: '例行提醒' }),
        ]),
      });
      expect(JSON.stringify(replace.mock.calls)).not.toContain('Private');
      h.setForeground(true);
      await flushAsync(8);
      expect(replace).toHaveBeenLastCalledWith(expect.objectContaining({ reminders: [] }));
      h.setForeground(false);
      await runtime.shutdown();
      expect(host.bridge.cancelAllForIdentity).toHaveBeenCalledWith({
        identityId: expect.stringMatching(/^ReminderScope_/),
      });
      expect(replace).toHaveBeenLastCalledWith(expect.objectContaining({ reminders: [] }));
    } finally {
      await h.cleanup();
    }
  });

  it('catches up due Task, Goal, and Routine reminders on offline cold start and delivers once', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'cold-task',
        title: 'Cold Task',
        dueAtMs: BASE_TIME,
        atMs: BASE_TIME,
      });
      seedGoalReminder(h.fixture.sql, {
        identityId: OWNER_A,
        goalKey: 'cold-goal',
        title: 'Cold Goal',
        dueAtMs: BASE_TIME,
        atMs: BASE_TIME,
      });
      seedRoutineReminder(h.fixture.sql, {
        identityId: OWNER_A,
        routineId: 'cold-routine',
        name: 'Cold Routine',
        localTime: '08:00',
        activatedAtMs: BASE_TIME,
      });

      // Boot at DUE_TIME (after Task/Goal/Routine became due).
      h.fixture.sql
        .prepare(
          `INSERT INTO task_local_reminder_cutovers (id, identity_id, cutover_at) VALUES (?, ?, ?)`,
        )
        .run(
          derivePrefixedId('MobileTaskLocalReminderCutover', ['default', OWNER_A]),
          OWNER_A,
          BASE_TIME,
        );
      h.fixture.sql
        .prepare(
          `INSERT INTO goal_local_reminder_cutovers (id, identity_id, cutover_at) VALUES (?, ?, ?)`,
        )
        .run(
          derivePrefixedId('MobileGoalLocalReminderCutover', ['default', OWNER_A]),
          OWNER_A,
          BASE_TIME,
        );
      h.setTime(DUE_TIME);

      const rt = await h.boot();
      expect(rt.localReminders).toBeDefined();
      await flushAsync();

      const liveFacts = h.notificationRows().filter((row) => row.deleted_at === null);
      expect(liveFacts).toHaveLength(3);
      expect(new Set(h.host!.shown.map((item) => item.businessId)).size).toBe(3);

      // Re-waking and re-running tick does not duplicate delivery.
      const deliveredBefore = h.host!.shown.length;
      await rt.localReminders!.wake(DUE_TIME + 1_000);
      await flushAsync();
      expect(h.host!.shown.length).toBe(deliveredBefore);
      expect(
        h.fixture.sql.prepare('SELECT COUNT(*) AS count FROM task_reminder_consumptions').get(),
      ).toEqual({
        count: 0,
      });
      expect(
        h.fixture.sql.prepare('SELECT COUNT(*) AS count FROM goal_reminder_consumptions').get(),
      ).toEqual({
        count: 0,
      });
    } finally {
      await h.cleanup();
    }
  }, 20_000);

  it('delivers Task and Goal reminders when foreground clock reaches due time', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'fg-task',
        title: 'FG Task',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });
      seedGoalReminder(h.fixture.sql, {
        identityId: OWNER_A,
        goalKey: 'fg-goal',
        title: 'FG Goal',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });

      const rt = await h.boot();
      expect(h.host!.shown).toHaveLength(0);

      // Advance foreground clock to due time and wake scanner.
      h.setTime(DUE_TIME);
      await rt.localReminders!.wake(DUE_TIME);
      h.emitWatch();
      await flushAsync();

      expect(h.notificationRows().filter((r) => r.deleted_at === null)).toHaveLength(2);
      expect(new Set(h.host!.shown.map((item) => item.businessId)).size).toBe(2);
    } finally {
      await h.cleanup();
    }
  });

  it('catches up reminders missed in background upon returning to foreground', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'bg-task',
        title: 'BG Task',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });
      seedGoalReminder(h.fixture.sql, {
        identityId: OWNER_A,
        goalKey: 'bg-goal',
        title: 'BG Goal',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });

      const rt = await h.boot();
      expect(h.host!.shown).toHaveLength(0);

      // Move to background and advance past due time.
      h.setForeground(false);
      await flushAsync();
      h.setTime(DUE_TIME + 5 * 60_000);
      await rt.localReminders!.wake(DUE_TIME + 5 * 60_000);
      await flushAsync();
      expect(h.host!.shown).toHaveLength(0);

      // Return to foreground -> catch-up scan + tick delivers once.
      h.setForeground(true);
      await flushAsync(12);
      expect(h.notificationRows().filter((r) => r.deleted_at === null)).toHaveLength(2);
      expect(new Set(h.host!.shown.map((item) => item.businessId)).size).toBe(2);
    } finally {
      await h.cleanup();
    }
  });

  it('revokes reminders on offline edit and deletion without delivering stale facts', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      const { taskId, occurrenceId } = seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'edit-task',
        title: 'Edit Task',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });
      const { goalId } = seedGoalReminder(h.fixture.sql, {
        identityId: OWNER_A,
        goalKey: 'edit-goal',
        title: 'Edit Goal',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });

      const rt = await h.boot();

      // Offline edit pushes both reminders one hour later.
      const laterDue = DUE_TIME + 60 * 60_000;
      const laterLocal = localDateAndTime(laterDue);
      h.fixture.sql.prepare('UPDATE task_plans SET schedule = ?, version = 2 WHERE id = ?').run(
        JSON.stringify({
          kind: 'OneTime',
          date: laterLocal.date,
          timing: { kind: 'At', time: laterLocal.time },
        }),
        taskId,
      );
      h.fixture.sql
        .prepare(
          'UPDATE task_occurrences SET schedule_date = ?, schedule_timing = ?, version = 2 WHERE id = ?',
        )
        .run(laterLocal.date, JSON.stringify({ kind: 'At', time: laterLocal.time }), occurrenceId);
      h.fixture.sql.prepare('UPDATE goals SET reminder_config = ?, version = 2 WHERE id = ?').run(
        JSON.stringify({
          enabled: true,
          triggers: [{ type: 'AbsoluteAt', value: laterDue, enabled: true }],
        }),
        goalId,
      );

      h.setTime(DUE_TIME);
      await rt.localReminders!.wake(DUE_TIME);
      await flushAsync();
      expect(h.host!.shown).toHaveLength(0);

      // Reach new due time -> reminders fire and are consumed.
      h.setTime(laterDue);
      await rt.localReminders!.wake(laterDue);
      h.emitWatch();
      await flushAsync();
      expect(h.notificationRows().filter((r) => r.deleted_at === null)).toHaveLength(2);

      // Delete both offline -> facts are revoked (soft-deleted) and pending dispatches cancelled.
      const deletedIso = new Date(laterDue + 1_000).toISOString();
      h.fixture.sql
        .prepare('UPDATE task_plans SET deleted_at = ?, version = 3 WHERE id = ?')
        .run(deletedIso, taskId);
      h.fixture.sql
        .prepare('UPDATE goals SET deleted_at = ?, version = 3 WHERE id = ?')
        .run(deletedIso, goalId);

      h.setTime(laterDue + 1_000);
      await rt.localReminders!.wake(laterDue + 1_000);
      await flushAsync();
      expect(h.notificationRows().filter((r) => r.deleted_at === null)).toHaveLength(0);
      expect(h.activeDispatchCount()).toBe(0);
    } finally {
      await h.cleanup();
    }
  });

  it('permanently closes account A ownership when switching to account B', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedAccount(h.fixture.sql, OWNER_B);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'switch-a',
        title: 'Task A',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });

      const rtA = await h.boot({ identity: OWNER_A });
      const taskKeyA = buildIdempotencyKeyString({
        identityId: OWNER_A,
        source: 'task',
        occurrenceKey: 'TaskReminder_switch-a',
      });
      expect(rtA.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(true);

      // Switch identity A -> B -> A: old runtime ownership stays permanently closed.
      h.setIdentity(OWNER_B);
      expect(rtA.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(false);
      expect(await rtA.localReminders!.allowsNotification(OWNER_A, taskKeyA)).toBe(false);
      h.setIdentity(OWNER_A);
      expect(rtA.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(false);
      expect(await rtA.localReminders!.allowsNotification(OWNER_A, taskKeyA)).toBe(false);

      // Ordinary notification still passes ownership gate.
      const sysKeyA = buildIdempotencyKeyString({
        identityId: OWNER_A,
        source: 'notification',
        occurrenceKey: 'sys-1',
      });
      expect(await rtA.localReminders!.allowsNotification(OWNER_A, sysKeyA)).toBe(true);

      await rtA.shutdown();

      // Account B starts fresh with its own isolated ownership.
      h.setIdentity(OWNER_B);
      const rtB = await h.boot({ identity: OWNER_B });
      expect(rtB.localReminders!.ownershipPolicy.isOwned(OWNER_B)).toBe(true);
      expect(rtB.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(false);
      expect(rtB.dbFilename).not.toBe(rtA.dbFilename);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps in-app Notification Fact intact when native permission is denied', async () => {
    const host = createHost(
      () => OWNER_A,
      permissionSnapshot({
        runtimePermissionGranted: false,
        canRequestRuntimePermission: false,
        notificationsEnabled: false,
        channelEnabled: false,
      }),
    );
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true, host });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      seedTaskReminder(h.fixture.sql, {
        identityId: OWNER_A,
        taskKey: 'denied-task',
        title: 'Denied Task',
        dueAtMs: DUE_TIME,
        atMs: BASE_TIME,
      });

      const rt = await h.boot();
      h.setTime(DUE_TIME);
      await rt.localReminders!.wake(DUE_TIME);
      h.emitWatch();
      await flushAsync();

      expect(h.host!.shown).toHaveLength(0);
      expect(h.host!.bridge.show).not.toHaveBeenCalled();
      const liveFacts = h.notificationRows().filter((r) => r.deleted_at === null);
      expect(liveFacts).toHaveLength(1);
      expect(liveFacts[0]!.title).toContain('Denied Task');
      expect(h.host!.presentation.port.getBanner().current).not.toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  it('keeps Task, Goal, and Routine businesses available when Notification initialization fails', async () => {
    const h = await createHarness({
      initialTime: BASE_TIME,
      localRemindersEnabled: true,
      failNotificationCompose: true,
    });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      const rt = await h.boot();
      expect(rt.taskClient).toBeDefined();
      expect(rt.goalClient).toBeDefined();
      expect(rt.routineClient).toBeDefined();
      expect(rt.notificationClient).toBeUndefined();
      expect(rt.localReminders).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it('does not duplicate instances across repeated init, foreground toggle, shutdown, and restart', async () => {
    const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: true });
    try {
      seedAccount(h.fixture.sql, OWNER_A);
      const first = await h.boot();
      const second = await h.boot();
      expect(second).toBe(first);

      // Foreground toggle cycle stops and resumes cleanly.
      h.setForeground(false);
      await flushAsync();
      h.setForeground(true);
      await flushAsync();

      // Repeated shutdown closes DB once and closes reminder admission.
      await Promise.all([first.shutdown(), first.shutdown()]);
      expect(h.closeSpy).toHaveBeenCalledTimes(1);
      expect(first.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(false);

      // Restart creates a fresh instance cleanly.
      const restarted = await h.boot();
      expect(restarted).not.toBe(first);
      expect(restarted.localReminders!.ownershipPolicy.isOwned(OWNER_A)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('preserves E3-b ordinary notification delivery with localRemindersEnabled off and on', async () => {
    for (const enabled of [false, true]) {
      const h = await createHarness({ initialTime: BASE_TIME, localRemindersEnabled: enabled });
      try {
        seedAccount(h.fixture.sql, OWNER_A);
        seedOrdinaryNotification(h.fixture.sql, {
          id: '550e8400-e29b-41d4-a716-446655440077',
          identityId: OWNER_A,
          occurrenceKey: `ordinary-${enabled ? 'on' : 'off'}`,
          title: 'Ordinary Notice',
          createdAtMs: BASE_TIME,
        });

        const rt = await h.boot();
        if (!enabled) expect(rt.localReminders).toBeUndefined();
        else expect(rt.localReminders).toBeDefined();

        h.emitWatch();
        await flushAsync();

        expect(h.host!.shown.some((item) => item.title === 'Ordinary Notice')).toBe(true);
      } finally {
        await h.cleanup();
      }
    }
  });
});
