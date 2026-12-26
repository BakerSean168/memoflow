import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeSchedule } from './compose-schedule';
import { boundIdentity } from './offline-context';
import { createOfflineService } from './offline-service';
import type { MobileTaskOfflineRuntime } from './runtime';
import type { WebRuntime } from '../runtime';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const other = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';
const baseTime = 1_700_000_000_000;

async function setup() {
  const fixture = createPowerSyncSqliteFixture();
  let identity = owner;
  const sync = vi.fn();
  const schedule = await composeSchedule(
    fixture.db,
    boundIdentity(owner, () => identity),
    sync,
  );
  onTestFinished(() => {
    schedule.dispose();
    fixture.close();
  });
  const loadHttp = vi.fn(async () => schedule.client);
  const client = createOfflineService(loadHttp, () => schedule.client);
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

function timedRange(start: number, end: number) {
  return { kind: 'Timed' as const, start, end };
}

it('finds locally created schedules immediately through the time range query', async () => {
  const { client, sync, loadHttp } = await setup();
  const created = data(
    await client.createSchedule({
      name: 'Offline planning',
      range: timedRange(baseTime + 1_000, baseTime + 2_000),
    }),
  );
  expect(created).toMatchObject({
    identityId: owner,
    title: 'Offline planning',
    version: 1,
    range: timedRange(baseTime + 1_000, baseTime + 2_000),
  });
  const found = data(
    await client.getSchedulesByTimeRange({
      startTime: baseTime,
      endTime: baseTime + 3_000,
    }),
  );
  expect(found.map((entry) => entry.id)).toEqual([created.id]);
  expect(sync).toHaveBeenCalledTimes(1);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('keeps expectedVersion on edit and returns the original conflict Result', async () => {
  const { client, sync, loadHttp } = await setup();
  const created = data(
    await client.createSchedule({
      name: 'Original',
      range: timedRange(baseTime + 1_000, baseTime + 2_000),
    }),
  );
  const edited = data(
    await client.updateSchedule(created.id, {
      name: 'Edited',
      range: timedRange(baseTime + 1_500, baseTime + 2_500),
      expectedVersion: created.version,
    }),
  );
  expect(edited).toMatchObject({ title: 'Edited', version: 2 });
  const conflict = await client.updateSchedule(created.id, {
    name: 'Stale',
    expectedVersion: created.version,
  });
  expect(conflict).toMatchObject({
    ok: false,
    error: {
      code: 'CONFLICT',
      context: { currentVersion: 2, expectedVersion: created.version },
    },
  });
  expect(sync).toHaveBeenCalledTimes(2);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('removes a deleted schedule from local lists', async () => {
  const { client, sync, loadHttp } = await setup();
  const keep = data(
    await client.createSchedule({
      name: 'Keep',
      range: timedRange(baseTime + 1_000, baseTime + 2_000),
    }),
  );
  const remove = data(
    await client.createSchedule({
      name: 'Remove',
      range: timedRange(baseTime + 3_000, baseTime + 4_000),
    }),
  );
  const deleted = await client.deleteSchedule(remove.id, remove.version);
  expect(deleted).toEqual({ ok: true, data: undefined });
  expect(data(await client.getSchedulesByAccount()).map((entry) => entry.id)).toEqual([keep.id]);
  expect(await client.getSchedule(remove.id)).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('rejects cross-identity reads and writes before touching the local database', async () => {
  const { client, sql, setIdentity, sync, loadHttp } = await setup();
  const created = data(
    await client.createSchedule({
      name: 'Private',
      range: timedRange(baseTime + 1_000, baseTime + 2_000),
    }),
  );
  sql
    .prepare(
      `INSERT INTO schedules (
        id, identity_id, title, range_kind, timed_start, timed_end,
        version, created_at, updated_at
      ) VALUES (?, ?, 'Other identity', 'Timed', ?, ?, 1, ?, ?)`,
    )
    .run(
      'other-schedule',
      other,
      new Date(baseTime + 1_000).toISOString(),
      new Date(baseTime + 2_000).toISOString(),
      new Date(baseTime).toISOString(),
      new Date(baseTime).toISOString(),
    );
  expect(await client.getSchedule('other-schedule')).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(
    data(
      await client.getSchedulesByTimeRange({
        startTime: baseTime,
        endTime: baseTime + 3_000,
      }),
    ).map((entry) => entry.id),
  ).toEqual([created.id]);
  for (const identity of ['', other]) {
    setIdentity(identity);
    expect(await client.getSchedule(created.id)).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.getSchedulesByAccount()).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(
      await client.createSchedule({
        name: 'Denied',
        range: timedRange(baseTime, baseTime + 1_000),
      }),
    ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
  }
  expect(sync).toHaveBeenCalledTimes(1);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('handles conflict detection and resolution and never calls HTTP while offline', async () => {
  const { client, sync, loadHttp } = await setup();
  const first = data(
    await client.createSchedule({
      name: 'First',
      range: timedRange(baseTime + 1_000, baseTime + 3_000),
    }),
  );
  const second = data(
    await client.createScheduleWithConflictDetection({
      name: 'Second',
      range: timedRange(baseTime + 2_000, baseTime + 4_000),
    }),
  );
  expect(second.conflicts).toMatchObject({
    hasConflict: true,
    conflicts: [{ scheduleId: first.id }],
  });
  expect(
    data(
      await client.detectConflicts({
        startTime: baseTime + 2_000,
        endTime: baseTime + 2_500,
      }),
    ),
  ).toMatchObject({ hasConflict: true });
  expect(
    data(
      await client.detectConflicts({
        startTime: baseTime + 2_000,
        endTime: baseTime + 2_500,
      }),
    ).conflicts.map((conflict) => conflict.scheduleId),
  ).toContain(first.id);
  expect(data(await client.getScheduleConflicts(second.schedule.id))).toMatchObject({
    hasConflict: true,
    conflicts: [{ scheduleId: first.id }],
  });
  const resolved = data(
    await client.resolveConflict(second.schedule.id, { resolution: 'ADJUST_START_TIME' }),
  );
  expect(resolved).toMatchObject({
    applied: { strategy: 'ADJUST_START_TIME' },
    schedule: {
      id: second.schedule.id,
      version: 2,
      range: timedRange(baseTime + 3_000, baseTime + 5_000),
    },
  });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('invalidates schedule-calendar when the schedules table changes', async () => {
  const fixture = createPowerSyncSqliteFixture();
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
    expect(runtime?.scheduleClient).toBeDefined();
    expect(watchListeners.some((listener) => listener.sql.includes('FROM schedules'))).toBe(true);
    invalidate.mockClear();
    await runtime!.scheduleClient!.createSchedule({
      name: 'Watched',
      range: timedRange(baseTime + 1_000, baseTime + 2_000),
    });
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        target: 'schedule-calendar',
        identityScope: owner,
        source: 'powersync',
      }),
    );
  } finally {
    await runtime?.shutdown();
    fixture.close();
  }
});
