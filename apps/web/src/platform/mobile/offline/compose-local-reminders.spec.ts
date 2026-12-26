import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type {
  NotificationRequestedOutboxInput,
  NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import {
  buildRoutineOccurrenceKey,
  createTemporaryOverride,
  createWallClockTrigger,
  type DurableLocalRoutineScanFailure,
  type DurableLocalSweepParticipant,
} from '@memoflow/routine/mobile';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { asInstant } from '@memoflow/time';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeLocalReminders } from './compose-local-reminders';
import { composeRoutine, ROUTINE_WATCH_TABLES } from './compose-routine';
import { boundIdentity } from './offline-context';

const OWNER = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const BASE_TIME = Date.parse('2026-12-26T08:00:00.000Z');
const DUE_TIME = Date.parse('2026-12-26T09:00:00.000Z');
const SNOOZE_TIME = Date.parse('2026-12-26T09:10:00.000Z');

function dailyTrigger(localTime = '09:00') {
  return createWallClockTrigger({
    localTime,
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
}

function insertRoutine(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    id: string;
    name: string;
    triggerJson?: string | null;
    enabled?: 0 | 1;
    activatedAt?: number;
  },
) {
  const activatedIso = new Date(input.activatedAt ?? BASE_TIME).toISOString();
  sql
    .prepare(
      `INSERT INTO routine_definitions
        (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      input.id,
      OWNER,
      input.name,
      `${input.name} desc`,
      input.enabled ?? 1,
      input.triggerJson === undefined ? JSON.stringify(dailyTrigger()) : input.triggerJson,
      activatedIso,
      activatedIso,
      activatedIso,
    );
}

function insertOccurrence(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    id: string;
    routineId: string;
    occurrenceKey: string;
    becameDueAt: number;
    resolutionState: 'Open' | 'Satisfied' | 'Skipped' | 'Expired';
    resolvedAt?: number | null;
  },
) {
  const dueIso = new Date(input.becameDueAt).toISOString();
  const resolvedIso = input.resolvedAt == null ? null : new Date(input.resolvedAt).toISOString();
  sql
    .prepare(
      `INSERT INTO routine_occurrences
        (id, identity_id, routine_id, source, occurrence_key, scheduled_for, source_revision,
         idempotency_key, status, trigger_kind, became_due_at, resolution_state, resolved_at,
         attempt, created_at, updated_at)
       VALUES (?, ?, ?, 'routine', ?, ?, '1', ?, 'succeeded', 'WallClock', ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      input.id,
      OWNER,
      input.routineId,
      input.occurrenceKey,
      dueIso,
      `idem:${input.occurrenceKey}`,
      dueIso,
      input.resolutionState,
      resolvedIso,
      dueIso,
      dueIso,
    );
}

function insertOverride(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  routineId: string,
  override: ReturnType<typeof createTemporaryOverride>,
) {
  const nowIso = new Date(BASE_TIME).toISOString();
  sql
    .prepare(
      `INSERT INTO routine_temporary_overrides
        (id, identity_id, routine_id, override_json, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(`override:${routineId}`, OWNER, routineId, JSON.stringify(override), nowIso, nowIso);
}

function createFakeWriter(
  onEnqueue?: (input: NotificationRequestedOutboxInput) => Promise<void> | void,
) {
  const enqueued: NotificationRequestedOutboxInput[] = [];
  const writer: NotificationRequestedWriterPort = {
    async enqueueNotificationRequested(input, options) {
      expect(options?.txClient).toBeDefined();
      await onEnqueue?.(input);
      enqueued.push(input);
      const nowIso = new Date(BASE_TIME).toISOString();
      return {
        schemaVersion: 1,
        operationId: input.operationId,
        identityId: input.envelope.identityId,
        source: input.envelope.source,
        occurrenceKey: input.envelope.occurrenceKey,
        idempotencyKey: input.envelope.idempotencyKey,
        status: 'succeeded',
        attempt: 1,
        lease: null,
        lastError: null,
        nextRetryAt: null,
        deadLetterAt: null,
        correlationId: input.correlationId ?? null,
        causationId: input.causationId ?? null,
        attemptsHistory: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        finishedAt: nowIso,
      };
    },
  };
  return { writer, enqueued };
}

function setup(
  overrides?: Partial<{
    watch: IElectronDatabase['watch'];
    participants: readonly DurableLocalSweepParticipant[];
    onEnqueue: (input: NotificationRequestedOutboxInput) => Promise<void> | void;
    wrapDb: (db: IElectronDatabase) => IElectronDatabase;
    useComposeRoutine: boolean;
    initialActive: boolean;
    initialOwned: boolean;
    initialTime: number;
  }>,
) {
  const fixture = createPowerSyncSqliteFixture();
  onTestFinished(() => fixture.close());
  let nowMs = overrides?.initialTime ?? BASE_TIME;
  let active = overrides?.initialActive ?? true;
  let owned = overrides?.initialOwned ?? true;
  let identity = OWNER;
  const failures: DurableLocalRoutineScanFailure[] = [];
  const fakeWriter = createFakeWriter(overrides?.onEnqueue);
  const rawDb: IElectronDatabase = { ...fixture.db, watch: overrides?.watch };
  const db = overrides?.wrapDb ? overrides.wrapDb(rawDb) : rawDb;
  const getIdentityId = boundIdentity(OWNER, () => identity);
  const setIntervalSpy = vi.fn(
    () => ({ unref: vi.fn() }) as unknown as ReturnType<typeof globalThis.setInterval>,
  );
  const clearIntervalSpy = vi.fn();

  const routine = overrides?.useComposeRoutine
    ? composeRoutine(db, getIdentityId, vi.fn(), vi.fn())
    : null;
  if (routine) onTestFinished(() => routine.dispose());

  const scanner = composeLocalReminders({
    db,
    getIdentityId,
    notificationRequestedWriter: fakeWriter.writer,
    runtimeContextStore: routine?.runtimeContextStore,
    subscribeRoutineChanges: routine?.subscribeChanges,
    participants: overrides?.participants,
    isActive: () => active,
    isOwned: () => owned,
    now: () => nowMs,
    setInterval: setIntervalSpy as unknown as typeof globalThis.setInterval,
    clearInterval: clearIntervalSpy as unknown as typeof globalThis.clearInterval,
    onScanFailure: (failure) => failures.push(failure),
  });
  onTestFinished(() => scanner.dispose());

  return {
    sql: fixture.sql,
    db,
    routine,
    scanner,
    enqueued: fakeWriter.enqueued,
    failures,
    setIntervalSpy,
    clearIntervalSpy,
    setTime: (value: number) => {
      nowMs = value;
    },
    setActive: (value: boolean) => {
      active = value;
    },
    setOwned: (value: boolean) => {
      owned = value;
    },
    setIdentity: (value: string) => {
      identity = value;
    },
    occurrenceRows: () =>
      fixture.sql
        .prepare(
          'SELECT routine_id, occurrence_key, resolution_state FROM routine_occurrences ORDER BY id',
        )
        .all() as Array<{ routine_id: string; occurrence_key: string; resolution_state: string }>,
  };
}

it('starts idempotently without duplicating timers, table watches or participant subscriptions', async () => {
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const watch = vi.fn((_sql: string, _params?: unknown[], options?: { signal?: AbortSignal }) => {
    const signal = options?.signal;
    return (async function* () {
      yield {};
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    })();
  });
  const ctx = setup({
    watch,
    participants: [{ sweep: vi.fn(async () => null), subscribe }],
  });

  await Promise.all([ctx.scanner.start(), ctx.scanner.start()]);
  await ctx.scanner.start();

  expect(ctx.scanner.isStarted).toBe(true);
  expect(ctx.setIntervalSpy).toHaveBeenCalledTimes(1);
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(watch).toHaveBeenCalledTimes(ROUTINE_WATCH_TABLES.length);

  await ctx.scanner.stop();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(ctx.clearIntervalSpy).toHaveBeenCalledTimes(1);
});

it('produces one occurrence and one notification request when due in the foreground', async () => {
  const ctx = setup({ initialTime: DUE_TIME });
  insertRoutine(ctx.sql, { id: 'routine-1', name: 'Stretch' });

  await ctx.scanner.start();
  await ctx.scanner.wake();
  await ctx.scanner.wake(DUE_TIME + 1_000);

  const expectedKey = buildRoutineOccurrenceKey('routine-1', asInstant(DUE_TIME));
  expect(ctx.occurrenceRows()).toEqual([
    { routine_id: 'routine-1', occurrence_key: expectedKey, resolution_state: 'Open' },
  ]);
  expect(ctx.enqueued).toHaveLength(1);
  expect(ctx.enqueued[0]!.envelope.occurrenceKey).toBe(expectedKey);
});

it('skips scanning while inactive and catches up missed reminders on foreground resume', async () => {
  const ctx = setup({ initialTime: DUE_TIME, initialActive: false });
  insertRoutine(ctx.sql, { id: 'routine-missed', name: 'Hydrate' });

  await ctx.scanner.start();
  await ctx.scanner.wake();
  expect(ctx.scanner.isStarted).toBe(false);
  expect(ctx.occurrenceRows()).toEqual([]);
  expect(ctx.enqueued).toEqual([]);

  ctx.setTime(DUE_TIME + 5 * 60_000);
  ctx.setActive(true);
  await ctx.scanner.wake();

  expect(ctx.occurrenceRows()).toHaveLength(1);
  expect(ctx.enqueued).toHaveLength(1);
});

it('does not re-request a terminal occurrence', async () => {
  const ctx = setup({ initialTime: DUE_TIME });
  insertRoutine(ctx.sql, { id: 'routine-done', name: 'Vitamins' });
  insertOccurrence(ctx.sql, {
    id: 'oc-done',
    routineId: 'routine-done',
    occurrenceKey: buildRoutineOccurrenceKey('routine-done', asInstant(DUE_TIME)),
    becameDueAt: DUE_TIME,
    resolutionState: 'Satisfied',
    resolvedAt: DUE_TIME + 60_000,
  });

  await ctx.scanner.start();
  await ctx.scanner.wake();

  expect(ctx.enqueued).toEqual([]);
});

it('re-reminds a bound snooze with a distinct notificationOccurrenceKey after snoozeUntil', async () => {
  const ctx = setup({ initialTime: DUE_TIME });
  const occurrenceKey = buildRoutineOccurrenceKey('routine-snooze', asInstant(DUE_TIME));
  insertRoutine(ctx.sql, { id: 'routine-snooze', name: 'Walk' });
  insertOccurrence(ctx.sql, {
    id: 'oc-snooze',
    routineId: 'routine-snooze',
    occurrenceKey,
    becameDueAt: DUE_TIME,
    resolutionState: 'Open',
  });
  insertOverride(
    ctx.sql,
    'routine-snooze',
    createTemporaryOverride({
      snoozeUntil: asInstant(SNOOZE_TIME),
      snoozeOccurrence: { occurrenceKey, dueAt: asInstant(DUE_TIME) },
      suppressUntil: null,
      overrideIntervalMs: null,
      expiresAt: asInstant(SNOOZE_TIME + 60_000),
      reason: 'busy',
      source: 'user',
    }),
  );

  await ctx.scanner.start();
  expect(ctx.enqueued).toEqual([]);

  ctx.setTime(SNOOZE_TIME);
  await ctx.scanner.wake();

  expect(ctx.occurrenceRows()).toHaveLength(1);
  expect(ctx.enqueued).toHaveLength(1);
  expect(ctx.enqueued[0]!.envelope.occurrenceKey).toBe(`${occurrenceKey}:snooze:${SNOOZE_TIME}`);
});

it('isolates malformed definitions, writer errors and throwing participants', async () => {
  const healthySweep = vi.fn(async () => null);
  const ctx = setup({
    initialTime: DUE_TIME,
    participants: [
      {
        sweep: async () => {
          throw new Error('participant failed');
        },
      },
      { sweep: healthySweep },
    ],
    onEnqueue: async (input) => {
      if (input.envelope.relatedEntity?.id === 'routine-fail') {
        throw new Error('writer failed');
      }
    },
  });
  insertRoutine(ctx.sql, { id: 'routine-corrupt', name: 'Corrupt', triggerJson: '{bad json' });
  insertRoutine(ctx.sql, { id: 'routine-fail', name: 'Fail' });
  insertRoutine(ctx.sql, { id: 'routine-ok', name: 'Healthy' });

  await ctx.scanner.start();

  expect(ctx.enqueued.map((row) => row.envelope.relatedEntity?.id)).toEqual(['routine-ok']);
  expect(healthySweep).toHaveBeenCalled();
  expect(ctx.failures.length).toBeGreaterThanOrEqual(2);
  expect(ctx.failures.some((failure) => failure.routineId === 'routine-corrupt')).toBe(true);
});

it('reuses composeRoutine runtimeContextStore and rescans on Routine table changes', async () => {
  const changed = Promise.withResolvers<void>();
  const ctx = setup({
    initialTime: DUE_TIME,
    useComposeRoutine: true,
    watch: async function* (sql) {
      yield {};
      if (sql.includes('FROM routine_preferences ')) {
        await changed.promise;
        yield {};
      }
    },
  });
  const nowIso = new Date(BASE_TIME).toISOString();
  insertRoutine(ctx.sql, { id: 'routine-profile', name: 'Deep Work' });
  ctx.sql
    .prepare(
      `INSERT INTO routine_profiles (id, identity_id, name, description, enabled, version, created_at, updated_at)
       VALUES ('profile-work', ?, 'Work', null, 1, 1, ?, ?)`,
    )
    .run(OWNER, nowIso, nowIso);
  ctx.sql
    .prepare(
      `INSERT INTO routine_profile_memberships (id, identity_id, profile_id, routine_id, enabled, version, created_at, updated_at)
       VALUES ('mem-1', ?, 'profile-work', 'routine-profile', 1, 1, ?, ?)`,
    )
    .run(OWNER, nowIso, nowIso);

  await ctx.scanner.start();
  expect(ctx.enqueued).toEqual([]);

  ctx.routine!.runtimeContextStore.setProfileActive({
    identityId: OWNER,
    profileId: 'profile-work',
    active: true,
  });
  changed.resolve();

  await vi.waitFor(() => expect(ctx.enqueued).toHaveLength(1));
  expect(ctx.enqueued[0]!.envelope.relatedEntity?.id).toBe('routine-profile');
});

it('respects configurable ownership gate without hardcoding multi-device election', async () => {
  const ctx = setup({ initialTime: DUE_TIME, initialOwned: false });
  insertRoutine(ctx.sql, { id: 'routine-owned', name: 'Focus' });

  await ctx.scanner.start();
  await ctx.scanner.wake();
  expect(ctx.enqueued).toEqual([]);

  ctx.setOwned(true);
  await ctx.scanner.wake();
  expect(ctx.enqueued).toHaveLength(1);
});

it('closes admission, unsubscribes, waits for in-flight scans and ignores late callbacks on dispose', async () => {
  const queryStarted = Promise.withResolvers<void>();
  const releaseQuery = Promise.withResolvers<void>();
  let emitParticipantWake: (() => void) | undefined;
  let watchEmit: (() => void) | undefined;
  const participantUnsubscribe = vi.fn();

  const ctx = setup({
    initialTime: DUE_TIME,
    participants: [
      {
        sweep: vi.fn(async () => null),
        subscribe: (wake) => {
          emitParticipantWake = wake;
          return participantUnsubscribe;
        },
      },
    ],
    watch: () =>
      (async function* () {
        yield {};
        await new Promise<void>((resolve) => {
          watchEmit = resolve;
        });
        yield {};
      })(),
    wrapDb: (inner) => ({
      ...inner,
      async getAll<T>(query: string, params?: unknown[]) {
        if (query.includes('FROM routine_definitions')) {
          queryStarted.resolve();
          await releaseQuery.promise;
        }
        return inner.getAll<T>(query, params);
      },
    }),
  });
  insertRoutine(ctx.sql, { id: 'routine-late', name: 'Late' });

  const starting = ctx.scanner.start();
  await queryStarted.promise;

  let disposeSettled = false;
  const disposing = Promise.all([ctx.scanner.dispose(), ctx.scanner.dispose()]).then(() => {
    disposeSettled = true;
  });
  expect(participantUnsubscribe).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(disposeSettled).toBe(false);

  releaseQuery.resolve();
  await Promise.all([starting, disposing]);
  expect(disposeSettled).toBe(true);

  emitParticipantWake?.();
  watchEmit?.();
  await ctx.scanner.start();
  await ctx.scanner.wake();
  await ctx.scanner.stop();

  expect(ctx.occurrenceRows()).toEqual([]);
  expect(ctx.enqueued).toEqual([]);
  expect(ctx.failures).toEqual([]);
});

it('stops the old production chain after closing ownership while allowing non-reminder notifications', async () => {
  const ctx = setup({ initialTime: DUE_TIME });
  insertRoutine(ctx.sql, { id: 'routine-close', name: 'Read' });

  await ctx.scanner.start();
  await ctx.scanner.wake();
  expect(ctx.enqueued).toHaveLength(1);
  const routineKey = ctx.enqueued[0]!.envelope.idempotencyKey;
  const nonReminderKey = buildIdempotencyKeyString({
    identityId: OWNER,
    source: 'notification',
    occurrenceKey: 'system-notice-1',
  });

  expect(await ctx.scanner.allowsNotification(OWNER, routineKey)).toBe(true);
  expect(await ctx.scanner.allowsNotification(OWNER, nonReminderKey)).toBe(true);

  ctx.scanner.ownershipPolicy.close();
  insertRoutine(ctx.sql, { id: 'routine-after-close', name: 'Walk' });
  await ctx.scanner.wake(DUE_TIME + 1_000);

  expect(ctx.enqueued).toHaveLength(1);
  expect(await ctx.scanner.allowsNotification(OWNER, routineKey)).toBe(false);
  expect(await ctx.scanner.allowsNotification(OWNER, nonReminderKey)).toBe(true);
});

it('prevents the old identity scanner from writing into a newly switched account', async () => {
  const otherOwner = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';
  const fixture = createPowerSyncSqliteFixture();
  onTestFinished(() => fixture.close());
  let currentIdentity = OWNER;
  const fakeWriter = createFakeWriter();
  const scanner = composeLocalReminders({
    db: fixture.db,
    getIdentityId: () => currentIdentity,
    notificationRequestedWriter: fakeWriter.writer,
    now: () => DUE_TIME,
    setInterval: vi.fn(
      () => ({ unref: vi.fn() }) as unknown as ReturnType<typeof globalThis.setInterval>,
    ) as unknown as typeof globalThis.setInterval,
    clearInterval: vi.fn() as unknown as typeof globalThis.clearInterval,
  });
  onTestFinished(() => scanner.dispose());

  // Switch active identity from OWNER -> otherOwner before scanning.
  currentIdentity = otherOwner;
  fixture.sql
    .prepare(
      `INSERT INTO routine_definitions
        (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
       VALUES ('routine-b', ?, 'Other', null, 1, ?, ?, 1, ?, ?)`,
    )
    .run(
      otherOwner,
      JSON.stringify(dailyTrigger()),
      new Date(BASE_TIME).toISOString(),
      new Date(BASE_TIME).toISOString(),
      new Date(BASE_TIME).toISOString(),
    );

  await scanner.start();
  await scanner.wake();

  expect(fakeWriter.enqueued).toEqual([]);
  expect(scanner.ownershipPolicy.isOwned(OWNER)).toBe(false);
  expect(scanner.ownershipPolicy.isOwned(otherOwner)).toBe(false);
});

it('skips duplicate enqueue when a Notification Fact already exists on restart', async () => {
  const ctx = setup({ initialTime: DUE_TIME });
  const expectedKey = buildRoutineOccurrenceKey('routine-fact', asInstant(DUE_TIME));
  const idempotencyKey = buildIdempotencyKeyString({
    identityId: OWNER,
    source: 'routine',
    occurrenceKey: expectedKey,
  });
  insertRoutine(ctx.sql, { id: 'routine-fact', name: 'Journal' });
  ctx.sql
    .prepare(
      `INSERT INTO notifications
        (id, identity_id, workflow_key, topic, idempotency_key, title, content, type, category,
         created_at, updated_at)
       VALUES ('fact-existing', ?, 'routine.intervention', 'routine.intervention', ?, 'Journal', 'Write',
               'Reminder', 'Reminder', ?, ?)`,
    )
    .run(OWNER, idempotencyKey, new Date(DUE_TIME).toISOString(), new Date(DUE_TIME).toISOString());

  await ctx.scanner.start();
  await ctx.scanner.wake();

  expect(ctx.enqueued).toEqual([]);
  expect(ctx.occurrenceRows()).toHaveLength(1);
});

it('rolls back occurrence materialization when notification enqueue fails', async () => {
  const ctx = setup({
    initialTime: DUE_TIME,
    onEnqueue: () => {
      throw new Error('enqueue failed');
    },
  });
  insertRoutine(ctx.sql, { id: 'routine-rollback', name: 'Meditate' });

  await ctx.scanner.start();

  expect(ctx.occurrenceRows()).toEqual([]);
  expect(ctx.enqueued).toEqual([]);
  expect(ctx.failures.length).toBeGreaterThanOrEqual(1);
});
