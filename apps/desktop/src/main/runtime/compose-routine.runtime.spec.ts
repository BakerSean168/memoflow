import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asInstant, createTimeContext } from '@memoflow/time';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PowerSyncDatabase } from '@powersync/node';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { createTaskPowerSyncRepositories } from '@memoflow/task';
import { createGoalPowerSyncRepositories } from '@memoflow/goal';
import { composeTaskLocalReminders } from './compose-task';
import { composeGoalLocalReminders } from './compose-goal';
import { createNotificationPowerSyncRepositories } from '@memoflow/notification';
import type {
  IElectronDatabase,
  IElectronDatabaseQueryResult,
  IElectronDatabaseTransaction,
} from '@memoflow/desktop-contracts';
import type { NotificationRequestedWriterPort } from '@memoflow/notification';
import {
  createActiveUsageTrigger,
  createElapsedTrigger,
  computeRoutineScheduleRevision,
  createWallClockTrigger,
  registerRoutineNotificationOwnerCommands,
  type RoutineNotificationOwnerCommandRegistry,
  type RoutineTrigger,
} from '@memoflow/routine/server';
import {
  createDurableLocalRoutineRuntime,
  type DurableLocalOccurrenceDue,
  type DurableLocalOccurrenceSnapshot,
  type DurableLocalRoutineRegistration,
  type DurableLocalRoutineScanFailure,
  type IdleSensorPort,
  ProtocolBreakCompletionFact,
  UserIdleObserved,
  UserResumeObserved,
} from '@memoflow/routine/routine-runtime';
import { composeRoutine } from './compose-routine';

it('stops admitting sweeps immediately but waits for pending owner persistence', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const persisted = vi.fn();
  const runtime = createDurableLocalRoutineRuntime({
    onOccurrenceDue: vi.fn(),
    sweepParticipants: [
      {
        async sweep() {
          await pending;
          persisted();
          return null;
        },
      },
    ],
  });
  const starting = runtime.start();
  const stopped = vi.fn();
  const closing = runtime.stop().then(stopped);
  expect(runtime.isStarted).toBe(false);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  finish();
  await Promise.all([starting, closing]);
  expect(persisted).toHaveBeenCalledBefore(stopped);
});

it.each(['Elapsed', 'WallClock'] as const)(
  'retries a failed %s presentation while committing the rest of the batch',
  async (kind) => {
    const start = Date.parse('2026-09-21T08:59:59Z');
    const dueAt = start + 1_000;
    const delivered: DurableLocalOccurrenceDue[] = [];
    const failure = new Error('notification store offline');
    const writer = vi.fn(async (event: DurableLocalOccurrenceDue) => {
      delivered.push(event);
      if (delivered.length === 1) throw failure;
    });
    const runtime = createDurableLocalRoutineRuntime({
      now: () => start,
      onOccurrenceDue: writer,
    });
    runtime.replaceRegistrations(
      ['A', 'B', 'C'].map((routineId) => ({
        identityId: 'identity-1',
        routineId,
        routineName: routineId,
        routineDescription: null,
        trigger:
          kind === 'Elapsed'
            ? createElapsedTrigger({
                durationMs: 1_000,
                timingOwner: 'scheduler',
                anchor: 'routine-activation',
              })
            : createWallClockTrigger({
                localTime: '09:00',
                timeZone: 'UTC',
                recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
              }),
        scheduleRevision: '1',
        sourceRevision: '1',
        activatedAt: start,
        occurrences: [],
        gates: { routineEnabled: true },
      })),
    );

    await expect(runtime.advance(dueAt)).rejects.toBe(failure);
    expect(delivered.map((event) => event.routineId)).toEqual(['A', 'B', 'C']);
    await runtime.advance(dueAt + 30_000);
    // A's failed write is retried as the exact pending presentation. Elapsed B/C
    // are still Open, so their same business occurrence re-presents on the newer
    // deterministic slot. WallClock cycles stay keyed by their own occurrence.
    expect(delivered.map((event) => event.routineId)).toEqual(
      kind === 'Elapsed' ? ['A', 'B', 'C', 'A', 'B', 'C'] : ['A', 'B', 'C', 'A'],
    );
    expect(delivered[3]).toEqual(delivered[0]);
    await runtime.advance(dueAt + 30_000);
    expect(writer).toHaveBeenCalledTimes(kind === 'Elapsed' ? 7 : 4);
  },
);

it('isolates a throwing definition so legal due routines still deliver in the same batch', async () => {
  const start = Date.parse('2026-09-21T08:59:59Z');
  const dueAt = start + 1_000;
  const delivered: DurableLocalOccurrenceDue[] = [];
  const failures: DurableLocalRoutineScanFailure[] = [];
  const brokenTrigger = {
    type: 'WallClock',
    timingOwner: 'scheduler',
    localTime: '09:00',
    timeZone: 'UTC',
    recurrence: {
      startDate: '2026-09-21',
      frequency: 'weekly',
      interval: 1,
      byWeekday: [],
      count: null,
      until: null,
    },
  } as unknown as RoutineTrigger;
  const runtime = createDurableLocalRoutineRuntime({
    now: () => start,
    onOccurrenceDue: (event) => {
      delivered.push(event);
    },
    onScanFailure: (failure) => failures.push(failure),
  });
  runtime.replaceRegistrations([
    {
      identityId: 'identity-1',
      routineId: 'routine-broken',
      routineName: 'Broken weekly',
      routineDescription: null,
      trigger: brokenTrigger,
      scheduleRevision: 'broken',
      sourceRevision: '1',
      activatedAt: start,
      occurrences: [],
      gates: { routineEnabled: true },
    },
    {
      identityId: 'identity-1',
      routineId: 'routine-valid',
      routineName: 'Valid daily',
      routineDescription: null,
      trigger: createWallClockTrigger({
        localTime: '09:00',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      scheduleRevision: 'valid',
      sourceRevision: '1',
      activatedAt: start,
      occurrences: [],
      gates: { routineEnabled: true },
    },
  ]);

  await expect(runtime.advance(dueAt)).resolves.toBeUndefined();

  expect(delivered.map((event) => event.routineId)).toEqual(['routine-valid']);
  expect(failures).toEqual([
    expect.objectContaining({
      phase: 'registration',
      identityId: 'identity-1',
      routineId: 'routine-broken',
    }),
  ]);
  expect(failures[0]?.error).toBeInstanceOf(TypeError);
});

it('reports a failed started sweep instead of swallowing it', async () => {
  const failures: DurableLocalRoutineScanFailure[] = [];
  const runtime = createDurableLocalRoutineRuntime({
    now: () => 1_000,
    loadRegistrations: async () => {
      throw new Error('routine store offline');
    },
    onOccurrenceDue: vi.fn(),
    onScanFailure: (failure) => failures.push(failure),
  });

  await expect(runtime.start()).resolves.toBeUndefined();
  runtime.stop();

  expect(failures).toEqual([
    expect.objectContaining({ phase: 'sweep', identityId: null, routineId: null }),
  ]);
  expect(failures[0]?.error).toBeInstanceOf(Error);
});

it.each(['Open', 'Satisfied'] as const)(
  'keeps WallClock cycles independent of an old %s occurrence and snooze',
  async (resolutionState) => {
    const monday = Date.parse('2026-09-21T09:00:00Z');
    const tuesday = monday + 86_400_000;
    const due: DurableLocalOccurrenceDue[] = [];
    const occurrences: DurableLocalOccurrenceSnapshot[] = [
      {
        occurrenceKey: `routine:routine-1:oc:${monday}`,
        triggerKind: 'WallClock',
        sourceRevision: '1',
        resolutionState,
        resolvedAt: resolutionState === 'Satisfied' ? monday + 900_000 : null,
        becameDueAt: monday,
      },
    ];
    const registration: DurableLocalRoutineRegistration = {
      identityId: 'identity-1',
      routineId: 'routine-1',
      routineName: 'Daily',
      routineDescription: null,
      trigger: createWallClockTrigger({
        localTime: '09:00',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      scheduleRevision: 'daily',
      sourceRevision: '1',
      activatedAt: monday - 1,
      occurrences,
      gates: {
        routineEnabled: true,
        temporaryOverride: {
          snoozeUntil: asInstant(monday + 600_000),
          snoozeOccurrence: {
            occurrenceKey: `routine:routine-1:oc:${monday}`,
            dueAt: asInstant(monday),
          },
          expiresAt: asInstant(monday + 600_000),
          suppressUntil: null,
          overrideIntervalMs: null,
          reason: 'test',
          source: 'user',
        },
      },
    };
    const runtime = createDurableLocalRoutineRuntime({
      now: () => tuesday,
      loadRegistrations: async () => [registration],
      onOccurrenceDue: (event) => {
        due.push(event);
        if (!occurrences.some((fact) => fact.occurrenceKey === event.occurrenceKey)) {
          occurrences.unshift({
            occurrenceKey: event.occurrenceKey,
            triggerKind: 'WallClock',
            sourceRevision: '1',
            resolutionState: 'Open',
            resolvedAt: null,
            becameDueAt: event.dueAt,
          });
        }
      },
    });
    await runtime.advance(tuesday);
    await runtime.advance(tuesday + 30_000);
    expect(
      due.filter((event) => event.occurrenceKey === `routine:routine-1:oc:${tuesday}`),
    ).toEqual([expect.objectContaining({ dueAt: tuesday })]);
    expect(
      due.filter((event) => event.notificationOccurrenceKey?.includes(`${tuesday}:snooze`)),
    ).toEqual([]);
    expect(
      due.filter((event) => event.occurrenceKey === occurrences[1]?.occurrenceKey),
    ).toHaveLength(resolutionState === 'Open' ? 1 : 0);
  },
);

it('re-presents only the bound occurrence when yesterday and today are both open', async () => {
  const monday = Date.parse('2026-09-21T09:00:00Z');
  const tuesday = monday + 86_400_000;
  const snoozeUntil = tuesday + 600_000;
  const due: DurableLocalOccurrenceDue[] = [];
  const registration: DurableLocalRoutineRegistration = {
    identityId: 'identity-1',
    routineId: 'routine-1',
    routineName: 'Daily',
    routineDescription: null,
    trigger: createWallClockTrigger({
      localTime: '09:00',
      timeZone: 'UTC',
      recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
    }),
    scheduleRevision: 'daily',
    sourceRevision: '1',
    activatedAt: monday - 1,
    occurrences: [
      {
        occurrenceKey: `routine:routine-1:oc:${monday}`,
        triggerKind: 'WallClock',
        sourceRevision: '1',
        resolutionState: 'Open',
        resolvedAt: null,
        becameDueAt: monday,
      },
      {
        occurrenceKey: `routine:routine-1:oc:${tuesday}`,
        triggerKind: 'WallClock',
        sourceRevision: '1',
        resolutionState: 'Open',
        resolvedAt: null,
        becameDueAt: tuesday,
      },
    ],
    gates: {
      routineEnabled: true,
      temporaryOverride: {
        snoozeUntil: asInstant(snoozeUntil),
        snoozeOccurrence: {
          occurrenceKey: `routine:routine-1:oc:${monday}`,
          dueAt: asInstant(monday),
        },
        expiresAt: asInstant(snoozeUntil),
        suppressUntil: null,
        overrideIntervalMs: null,
        reason: 'snooze yesterday',
        source: 'user',
      },
    },
  };
  const runtime = createDurableLocalRoutineRuntime({
    now: () => snoozeUntil,
    loadRegistrations: async () => [registration],
    onOccurrenceDue: (event) => due.push(event),
  });
  await runtime.advance(snoozeUntil);
  expect(due).toEqual([
    expect.objectContaining({
      occurrenceKey: `routine:routine-1:oc:${monday}`,
      notificationOccurrenceKey: `routine:routine-1:oc:${monday}:snooze:${snoozeUntil}`,
    }),
  ]);
});

it('presents an occurrence snoozed before its due time at snooze expiry', async () => {
  const dueAt = Date.parse('2026-09-21T10:00:00Z');
  const snoozeUntil = dueAt + 30 * 60_000;
  const due: DurableLocalOccurrenceDue[] = [];
  const registration: DurableLocalRoutineRegistration = {
    identityId: 'identity-1',
    routineId: 'routine-1',
    routineName: 'Daily',
    routineDescription: null,
    trigger: createWallClockTrigger({
      localTime: '10:00',
      timeZone: 'UTC',
      recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
    }),
    scheduleRevision: 'daily',
    sourceRevision: '1',
    activatedAt: dueAt - 3_600_000,
    occurrences: [],
    gates: {
      routineEnabled: true,
      temporaryOverride: {
        snoozeUntil: asInstant(snoozeUntil),
        snoozeOccurrence: {
          occurrenceKey: `routine:routine-1:oc:${dueAt}`,
          dueAt: asInstant(dueAt),
        },
        expiresAt: asInstant(snoozeUntil),
        suppressUntil: null,
        overrideIntervalMs: null,
        reason: 'early snooze',
        source: 'user',
      },
    },
  };
  const runtime = createDurableLocalRoutineRuntime({
    now: () => dueAt,
    loadRegistrations: async () => [registration],
    onOccurrenceDue: (event) => due.push(event),
  });
  // Original instant passes silently; the bound occurrence appears at expiry.
  await runtime.advance(dueAt);
  expect(due).toEqual([]);
  await runtime.advance(snoozeUntil);
  expect(due).toEqual([
    expect.objectContaining({
      occurrenceKey: `routine:routine-1:oc:${dueAt}`,
      dueAt: snoozeUntil,
      notificationOccurrenceKey: `routine:routine-1:oc:${dueAt}:snooze:${snoozeUntil}`,
    }),
  ]);
});

it('does not let an Open occurrence from a previous Elapsed plan block the current plan', async () => {
  const due = vi.fn();
  const runtime = createDurableLocalRoutineRuntime({ now: () => 2000, onOccurrenceDue: due });
  runtime.replaceRegistrations([
    {
      identityId: 'identity-1',
      routineId: 'routine-1',
      routineName: 'Elapsed',
      routineDescription: null,
      trigger: {
        type: 'Elapsed',
        timingOwner: 'scheduler',
        durationMs: 1000,
        anchor: 'routine-activation',
      },
      scheduleRevision: 'new',
      sourceRevision: '2',
      activatedAt: 1000,
      occurrences: [
        {
          occurrenceKey: 'routine:routine-1:elapsed:revision-old:activation-0:1',
          triggerKind: 'Elapsed',
          sourceRevision: '1',
          resolutionState: 'Open',
          resolvedAt: null,
          becameDueAt: 500,
        },
      ],
      gates: { routineEnabled: true },
    },
  ]);
  await runtime.advance();
  expect(due).toHaveBeenCalledWith(
    expect.objectContaining({
      occurrenceKey: 'routine:routine-1:elapsed:revision-new:activation-1000:1',
      dueAt: 2000,
    }),
  );
});

it('drives an independent Owner on the same durable Routine sweep and deadline timer', async () => {
  vi.useFakeTimers();
  const base = Date.parse('2030-01-01T00:00:00Z');
  vi.setSystemTime(base);
  const sweep = vi
    .fn()
    .mockResolvedValueOnce(base + 15)
    .mockResolvedValue(null);
  const routine = vi.fn();
  const runtime = createDurableLocalRoutineRuntime({
    onOccurrenceDue: routine,
    sweepParticipants: [{ sweep }],
  });
  try {
    await runtime.start();
    expect(sweep).toHaveBeenCalledWith(base);
    await vi.advanceTimersByTimeAsync(15);
    expect(sweep).toHaveBeenCalledWith(base + 15);
    expect(routine).not.toHaveBeenCalled();
    await runtime.wake(base + 20);
    expect(sweep).toHaveBeenCalledWith(base + 20);
    runtime.stop();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sweep).toHaveBeenCalledTimes(3);
  } finally {
    runtime.stop();
    vi.useRealTimers();
  }
});

it('arms durable Elapsed deadlines instead of waiting for the compensation sweep', async () => {
  vi.useFakeTimers();
  const base = Date.parse('2030-01-01T00:00:00Z');
  vi.setSystemTime(base);
  let occurrences: DurableLocalOccurrenceSnapshot[] = [];
  const due: DurableLocalOccurrenceDue[] = [];
  const registration: DurableLocalRoutineRegistration = {
    identityId: 'identity-1',
    routineId: 'routine-1',
    routineName: 'Elapsed deadline',
    routineDescription: null,
    trigger: {
      type: 'Elapsed',
      timingOwner: 'scheduler',
      durationMs: 60_000,
      anchor: 'last-satisfied',
    },
    scheduleRevision: 'revision-1',
    sourceRevision: 'source-1',
    activatedAt: base,
    occurrences: [],
    gates: { routineEnabled: true },
  };
  const runtime = createDurableLocalRoutineRuntime({
    loadRegistrations: async () => [{ ...registration, occurrences }],
    compensationIntervalMs: 3_600_000,
    onOccurrenceDue: (event) => {
      due.push(event);
      if (occurrences.length === 0) {
        occurrences = [
          {
            occurrenceKey: event.occurrenceKey,
            triggerKind: 'Elapsed',
            sourceRevision: event.sourceRevision,
            resolutionState: 'Open',
            resolvedAt: null,
            becameDueAt: event.dueAt,
          },
        ];
      }
    },
  });
  try {
    await runtime.start();
    expect(due).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(due).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ triggerKind: 'Elapsed', dueAt: base + 60_000 });

    // The committed occurrence arms its retry slot; a compensation-only lane
    // would stay silent for the whole 1h interval.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(due).toHaveLength(2);
    expect(due[1]).toMatchObject({
      triggerKind: 'Elapsed',
      scheduledFor: base + 120_000,
      dueAt: base + 60_000,
      notificationOccurrenceKey: expect.stringContaining(':retry:'),
    });
  } finally {
    runtime.stop();
    vi.useRealTimers();
  }
});

it('runs real Task and Goal Owners on one offline Profile sweep across edits, wake, completion and restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-reminder-pair-'));
  const open = () =>
    new PowerSyncDatabase({
      schema: PowerSyncAppSchema,
      database: { dbFilename: path.join(root, 'test-profile.sqlite'), readWorkerCount: 1 },
    });
  const at = (minute: number) => Date.UTC(2030, 0, 1, 10, minute);
  const cutover = new Date(at(0)).toISOString();
  const identityId = derivePrefixedId('IdentityId', ['isolated-sweep']);
  const taskId = derivePrefixedId('ITaskPlanId', ['isolated-sweep']);
  const occurrenceId = derivePrefixedId('ITaskOccurrenceId', ['isolated-sweep']);
  const goalId = derivePrefixedId('IGoalId', ['isolated-sweep']);
  const goalReminder = (minute: number) =>
    JSON.stringify({
      enabled: true,
      triggers: [{ type: 'AbsoluteAt', value: at(minute), enabled: true }],
    });
  const time = (minute: number) => ({ kind: 'At', time: `10:0${minute}` });
  const taskSchedule = (minute: number) =>
    JSON.stringify({
      kind: 'OneTime',
      date: '2030-01-01',
      timing: time(minute),
    });
  const taskReminder = JSON.stringify({
    enabled: true,
    triggers: [{ type: 'Relative', absoluteTime: null, relativeValue: 1, relativeUnit: 'Minutes' }],
  });
  let now = at(0);
  let active = false;
  let db = open();
  let runtime: ReturnType<typeof composeRoutine>['durableLocalRuntime'] = null;
  const compose = () => {
    const userTimeContextPort = {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    };
    const options = { identityId, isActive: () => active, userTimeContextPort };
    return composeRoutine({
      db,
      identityId,
      notificationRequestedWriter: createNotificationPowerSyncRepositories(db).requestedWriter,
      // No Routine definition or activation: only the existing shared driver
      // runs the two test-profile participation ports.
      durableLocalExecution: { now: () => now },
      durableSweepParticipants: [
        composeTaskLocalReminders(db, options),
        composeGoalLocalReminders(db, options),
      ],
    }).durableLocalRuntime!;
  };
  const consumptions = () =>
    db.getAll<{ due_at: number; owner: string }>(`
    SELECT due_at, 'goal' AS owner FROM goal_reminder_consumptions
    UNION ALL SELECT due_at, 'task' AS owner FROM task_reminder_consumptions ORDER BY owner`);
  const requested = () => db.getAll('SELECT id FROM routine_local_notification_requested_outbox');
  try {
    await db.waitForReady();
    // Seed only the synthetic local profile's sync views. The Owners, not the
    // test, perform cutover acquisition, projection and durable intent writes.
    await db.execute('INSERT INTO accounts (id, status) VALUES (?, ?)', [identityId, 'Active']);
    await db.execute(
      `
      INSERT INTO notification_desktop_cutovers
        (id, protocol_version, mode, task_reminders_local, task_reminder_cutover_at, goal_reminders_local, goal_reminder_cutover_at)
      VALUES (?, 1, 'desktop-local', 1, ?, 1, ?)`,
      [identityId, cutover, cutover],
    );
    await db.execute(
      `
      INSERT INTO task_plans (id, identity_id, name, status, importance, schedule, reminder_config, version, created_at, updated_at)
      VALUES (?, ?, 'Offline Task', 'Active', 'Moderate', ?, ?, 1, ?, ?)`,
      [taskId, identityId, taskSchedule(4), taskReminder, cutover, cutover],
    );
    await db.execute(
      `
      INSERT INTO task_occurrences (id, identity_id, plan_id, occurrence_key, schedule_date, schedule_timing, importance_snapshot, status, version, created_at, updated_at)
      VALUES (?, ?, ?, 'acceptance-occurrence', '2030-01-01', ?, 'Moderate', 'Pending', 1, ?, ?)`,
      [occurrenceId, identityId, taskId, JSON.stringify(time(4)), cutover, cutover],
    );
    await db.execute(
      `
      INSERT INTO goals (id, identity_id, name, status, reminder_config, version, created_at, updated_at)
      VALUES (?, ?, 'Offline Goal', 'InProgress', ?, 1, ?, ?)`,
      [goalId, identityId, goalReminder(3), cutover, cutover],
    );
    runtime = compose();
    await runtime.advance();
    expect(await requested()).toHaveLength(0);
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toHaveLength(0);

    active = true;
    await runtime.advance();
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toHaveLength(1);
    expect(await db.getAll('SELECT id FROM goal_local_reminder_plans')).toHaveLength(1);

    // An offline edit moves both reminders past their original deadline.
    await db.execute('UPDATE task_plans SET schedule = ?, version = 2 WHERE id = ?', [
      taskSchedule(7),
      taskId,
    ]);
    await db.execute('UPDATE task_occurrences SET schedule_timing = ?, version = 2 WHERE id = ?', [
      JSON.stringify(time(7)),
      occurrenceId,
    ]);
    await db.execute('UPDATE goals SET reminder_config = ?, version = 2 WHERE id = ?', [
      goalReminder(6),
      goalId,
    ]);
    now = at(3);
    await runtime.wake(now);
    expect(await requested()).toHaveLength(0);
    now = at(6);
    await runtime.wake(now);
    expect(await requested()).toHaveLength(2);
    expect(await consumptions()).toEqual([
      { due_at: at(6), owner: 'goal' },
      { due_at: at(6), owner: 'task' },
    ]);
    runtime.stop();

    // Restart from disk, not from the earlier in-memory projection.
    await db.close();
    db = open();
    await db.waitForReady();
    runtime = compose();
    await runtime.wake(now);
    expect(await requested()).toHaveLength(2);
    expect(await consumptions()).toHaveLength(2);
    const taskOccurrences = createTaskPowerSyncRepositories(db).taskOccurrenceRepository;
    const occurrence = (await taskOccurrences.findByIdForIdentity(identityId, occurrenceId))!;
    occurrence.complete(undefined, undefined, undefined, undefined, now);
    await taskOccurrences.save(occurrence);
    const goals = createGoalPowerSyncRepositories(db).goalRepository;
    const goal = (await goals.findByIdForIdentity(identityId, goalId))!;
    goal.markAsCompleted();
    await goals.save(goal);
    await runtime.wake(now + 1);
    for (const table of ['task_local_reminder_plans', 'goal_local_reminder_plans']) {
      const rows = await db.getAll(`SELECT state FROM ${table} ORDER BY state`);
      expect(rows).toEqual([{ state: 'closed' }, { state: 'revoked' }]);
    }
    expect(await consumptions()).toHaveLength(2);
  } finally {
    runtime?.stop();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

class RoutineDb implements IElectronDatabase {
  private occurrences = new Map<string, Record<string, unknown>>();
  private interactions = new Map<string, Record<string, unknown>>();
  private overrides = new Map<string, Record<string, unknown>>();
  private definitionEnabled: boolean;
  private readonly definitionActivatedAt: string;
  private readonly definitionName: string;
  private readonly definitionDescription: string | null;
  private readonly routineId: string;

  constructor(
    private readonly triggerJson: string,
    private readonly definitionUpdatedAt = new Date().toISOString(),
    options: {
      activatedAt?: string;
      enabled?: boolean;
      name?: string;
      description?: string | null;
      routineId?: string;
    } = {},
  ) {
    this.routineId = options.routineId ?? 'routine-opaque';
    this.definitionActivatedAt = options.activatedAt ?? definitionUpdatedAt;
    this.definitionEnabled = options.enabled ?? true;
    this.definitionName = options.name ?? 'Stand & Move';
    this.definitionDescription = options.description ?? 'Take a short movement break.';
  }

  setDefinitionEnabled(enabled: boolean): void {
    this.definitionEnabled = enabled;
  }

  private occurrenceKey(identityId: unknown, routineId: unknown, occurrenceKey: unknown): string {
    return `${String(identityId)}\u0000${String(routineId)}\u0000${String(occurrenceKey)}`;
  }

  async getAll<T>(sql: string): Promise<T[]> {
    if (sql.includes('FROM routine_definitions')) {
      return [
        {
          id: this.routineId,
          identity_id: 'identity-1',
          name: this.definitionName,
          description: this.definitionDescription,
          enabled: this.definitionEnabled ? 1 : 0,
          trigger_json: this.triggerJson,
          activated_at: this.definitionActivatedAt,
          created_at: this.definitionUpdatedAt,
          version: 1,
          updated_at: this.definitionUpdatedAt,
        },
      ] as T[];
    }
    if (sql.includes('FROM routine_profile_memberships')) {
      return [
        {
          routine_id: this.routineId,
          profile_id: 'profile-1',
          identity_id: 'identity-1',
          enabled: 1,
          version: 1,
          created_at: this.definitionUpdatedAt,
          updated_at: this.definitionUpdatedAt,
          membership_enabled: 1,
          profile_enabled: 1,
        },
      ] as T[];
    }
    if (sql.includes('FROM routine_profiles')) {
      return [await this.getOptional<T>(sql)] as T[];
    }
    if (sql.includes('FROM routine_preferences')) return [] as T[];
    if (sql.includes('FROM routine_temporary_overrides')) {
      return [...this.overrides.values()] as T[];
    }
    if (sql.includes('FROM routine_occurrences')) {
      const kinds = sql.includes("IN ('WallClock', 'Elapsed')")
        ? ['WallClock', 'Elapsed']
        : sql.includes("= 'ActiveUsage'")
          ? ['ActiveUsage']
          : ['Elapsed', 'ActiveUsage'];
      return [...this.occurrences.values()]
        .filter(
          (row) => row.identity_id === 'identity-1' && kinds.includes(String(row.trigger_kind)),
        )
        .sort((a, b) => String(b.became_due_at).localeCompare(String(a.became_due_at)))
        .map((row) => ({
          routine_id: row.routine_id,
          occurrence_key: row.occurrence_key,
          trigger_kind: row.trigger_kind,
          source_revision: row.source_revision,
          resolution_state: row.resolution_state,
          resolved_at: row.resolved_at,
          became_due_at: row.became_due_at,
        })) as T[];
    }
    if (sql.includes('FROM routine_interactions')) {
      return [...this.interactions.values()] as T[];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }

  async getOptional<T>(sql: string, parameters: unknown[] = []): Promise<T | null> {
    if (sql.includes('FROM routine_definitions')) {
      return {
        id: this.routineId,
        identity_id: 'identity-1',
        name: this.definitionName,
        description: this.definitionDescription,
        enabled: this.definitionEnabled ? 1 : 0,
        trigger_json: this.triggerJson,
        activated_at: this.definitionActivatedAt,
        version: 1,
        created_at: this.definitionUpdatedAt,
        updated_at: this.definitionUpdatedAt,
      } as T;
    }
    if (sql.includes('FROM routine_profiles')) {
      return {
        id: 'profile-1',
        identity_id: 'identity-1',
        name: 'Work',
        description: null,
        enabled: 1,
        version: 1,
        created_at: new Date(1).toISOString(),
        updated_at: new Date(1).toISOString(),
      } as T;
    }
    if (sql.includes('FROM routine_temporary_overrides')) {
      if (sql.includes('COUNT(*)')) {
        return { count: [...this.overrides.values()].length } as T;
      }
      const row = [...this.overrides.values()].find(
        (entry) => entry.identity_id === parameters[0] && entry.routine_id === parameters[1],
      );
      return (row as T | undefined) ?? null;
    }
    if (sql.includes('FROM routine_interactions')) {
      if (sql.includes('idempotency_key = ?')) {
        return (
          ([...this.interactions.values()].find((row) => row.idempotency_key === parameters[0]) as
            | T
            | undefined) ?? null
        );
      }
      if (sql.includes('id = ?')) {
        return (this.interactions.get(String(parameters[0])) as T | undefined) ?? null;
      }
    }
    if (sql.includes('FROM routine_occurrences')) {
      return (
        (this.occurrences.get(this.occurrenceKey(parameters[0], parameters[1], parameters[2])) as
          | T
          | undefined) ?? null
      );
    }
    return null;
  }

  async get<T>(sql: string, parameters: unknown[] = []): Promise<T> {
    const row = await this.getOptional<T>(sql, parameters);
    if (row == null) throw new Error('row not found');
    return row;
  }

  async execute(sql: string, parameters: unknown[] = []): Promise<IElectronDatabaseQueryResult> {
    if (sql.includes('INSERT INTO routine_occurrences')) {
      const [
        id,
        identityId,
        routineId,
        ,
        occurrenceKey,
        scheduledFor,
        sourceRevision,
        ,
        status,
        triggerKind,
        becameDueAt,
        resolutionState,
        resolvedAt,
        resolutionKind,
        resolutionReason,
        attempt,
        ownerToken,
        claimId,
        fencingToken,
        leaseExpiresAt,
        lastError,
        nextRetryAt,
        deadLetterAt,
        correlationId,
        causationId,
        historyJson,
        nextOccurrenceAt,
        createdAt,
        updatedAt,
        finishedAt,
      ] = parameters;
      this.occurrences.set(this.occurrenceKey(identityId, routineId, occurrenceKey), {
        id,
        identity_id: identityId,
        routine_id: routineId,
        occurrence_key: occurrenceKey,
        scheduled_for: scheduledFor,
        source_revision: sourceRevision,
        status,
        trigger_kind: triggerKind,
        became_due_at: becameDueAt,
        resolution_state: resolutionState,
        resolved_at: resolvedAt,
        resolution_kind: resolutionKind,
        resolution_reason: resolutionReason,
        attempt,
        owner_token: ownerToken,
        claim_id: claimId,
        fencing_token: fencingToken,
        lease_expires_at: leaseExpiresAt,
        last_error: lastError,
        next_retry_at: nextRetryAt,
        dead_letter_at: deadLetterAt,
        correlation_id: correlationId,
        causation_id: causationId,
        history_json: historyJson,
        next_occurrence_at: nextOccurrenceAt,
        created_at: createdAt,
        updated_at: updatedAt,
        finished_at: finishedAt,
      });
      return { rowsAffected: 1 };
    }
    if (sql.includes('INSERT INTO routine_interactions')) {
      const [
        id,
        idempotencyKey,
        identityId,
        routineId,
        occurrenceKey,
        action,
        actedAt,
        responseLatencyMs,
        snoozeDurationMs,
        metadataJson,
      ] = parameters;
      this.interactions.set(String(id), {
        id,
        idempotency_key: idempotencyKey,
        identity_id: identityId,
        routine_id: routineId,
        occurrence_key: occurrenceKey,
        action,
        acted_at: actedAt,
        response_latency_ms: responseLatencyMs,
        snooze_duration_ms: snoozeDurationMs,
        metadata_json: metadataJson,
      });
      return { rowsAffected: 1 };
    }
    if (sql.includes('INSERT INTO routine_temporary_overrides')) {
      const [identityId, routineId, overrideJson, version, createdAt, updatedAt, id] = parameters;
      this.overrides.set(String(routineId), {
        id,
        identity_id: identityId,
        routine_id: routineId,
        override_json: overrideJson,
        version,
        created_at: createdAt,
        updated_at: updatedAt,
      });
      return { rowsAffected: 1 };
    }
    if (sql.includes('UPDATE routine_temporary_overrides')) {
      const [overrideJson, updatedAt, identityId, routineId] = parameters;
      const entry = this.overrides.get(String(routineId));
      if (!entry || entry.identity_id !== identityId) return { rowsAffected: 0 };
      entry.override_json = overrideJson;
      entry.version = Number(entry.version) + 1;
      entry.updated_at = updatedAt;
      return { rowsAffected: 1 };
    }
    if (sql.includes('UPDATE routine_occurrences')) {
      const [
        state,
        resolvedAt,
        resolutionKind,
        resolutionReason,
        updatedAt,
        id,
        identityId,
        routineId,
      ] = parameters;
      const entry = [...this.occurrences.entries()].find(
        ([, row]) =>
          row.id === id &&
          row.identity_id === identityId &&
          row.routine_id === routineId &&
          row.resolution_state === 'Open',
      );
      if (!entry) return { rowsAffected: 0 };
      entry[1].resolution_state = state;
      entry[1].resolved_at = resolvedAt;
      entry[1].resolution_kind = resolutionKind;
      entry[1].resolution_reason = resolutionReason;
      entry[1].updated_at = updatedAt;
      return { rowsAffected: 1 };
    }
    return { rowsAffected: 0 };
  }

  seedOccurrence(input: {
    occurrenceKey: string;
    triggerKind: 'Elapsed' | 'ActiveUsage' | 'WallClock';
    sourceRevision: string;
    becameDueAt: number;
    resolutionState: 'Open' | 'Satisfied' | 'Skipped' | 'Expired';
    resolvedAt?: number | null;
  }): void {
    const key = this.occurrenceKey('identity-1', this.routineId, input.occurrenceKey);
    this.occurrences.set(key, {
      id: `seed:${input.occurrenceKey}`,
      identity_id: 'identity-1',
      routine_id: this.routineId,
      occurrence_key: input.occurrenceKey,
      scheduled_for: null,
      source_revision: input.sourceRevision,
      trigger_kind: input.triggerKind,
      became_due_at: new Date(input.becameDueAt).toISOString(),
      resolution_state: input.resolutionState,
      resolved_at: input.resolvedAt == null ? null : new Date(input.resolvedAt).toISOString(),
      resolution_kind: input.resolutionState === 'Satisfied' ? 'ExplicitComplete' : null,
      resolution_reason: null,
    });
  }

  /** Simulates a terminal fact synced from the retired cloud lane. */
  markResolved(occurrenceKey: string, state: 'Satisfied' | 'Skipped', resolvedAt: number): void {
    const row = this.occurrences.get(
      this.occurrenceKey('identity-1', this.routineId, occurrenceKey),
    );
    if (!row) throw new Error(`Unknown occurrence: ${occurrenceKey}`);
    row.resolution_state = state;
    row.resolved_at = new Date(resolvedAt).toISOString();
    row.resolution_kind = state === 'Satisfied' ? 'ExplicitComplete' : 'UserSkipped';
  }

  occurrence(occurrenceKey: string): Record<string, unknown> | null {
    return (
      this.occurrences.get(this.occurrenceKey('identity-1', this.routineId, occurrenceKey)) ?? null
    );
  }

  occurrenceCount(): number {
    return this.occurrences.size;
  }

  occurrenceKeys(): string[] {
    return [...this.occurrences.values()].map((row) => String(row.occurrence_key));
  }

  async writeTransaction<T>(
    callback: (tx: IElectronDatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const occurrences = new Map(this.occurrences);
    const interactions = new Map(this.interactions);
    const overrides = new Map(this.overrides);
    const tx: IElectronDatabaseTransaction = {
      execute: this.execute.bind(this),
      getAll: this.getAll.bind(this),
      get: this.get.bind(this),
      getOptional: this.getOptional.bind(this),
    };
    try {
      return await callback(tx);
    } catch (error) {
      this.occurrences = occurrences;
      this.interactions = interactions;
      this.overrides = overrides;
      throw error;
    }
  }
}

class ControlledIdleSensor implements IdleSensorPort {
  private idleListener: ((event: UserIdleObserved) => void) | null = null;
  private resumeListener: ((event: UserResumeObserved) => void) | null = null;

  getIdleDurationMs(): number {
    return 0;
  }

  onIdle(listener: (event: UserIdleObserved) => void): () => void {
    this.idleListener = listener;
    return () => {
      if (this.idleListener === listener) this.idleListener = null;
    };
  }

  onResume(listener: (event: UserResumeObserved) => void): () => void {
    this.resumeListener = listener;
    return () => {
      if (this.resumeListener === listener) this.resumeListener = null;
    };
  }

  emitIdle(event: UserIdleObserved): void {
    this.idleListener?.(event);
  }
}

interface OwnerCommandInvocation {
  identityId: string;
  notificationId: string;
  workflowKey: string;
  actionKey: string;
  owner: { type: string; id: string };
  commandKey: string;
  input: unknown;
  idempotencyKey: string;
}

/**
 * Minimal owner-command registry mirroring the Notification action seam: the
 * desktop popup executes exactly this registered handler through
 * ExecuteNotificationActionUseCase.
 */
class RecordingOwnerCommandRegistry {
  private readonly handlers = new Map<
    string,
    (invocation: OwnerCommandInvocation) => Promise<{ outcome: 'accepted' | 'rejected' }>
  >();

  register(registration: {
    workflowKey: string;
    ownerType: string;
    commandKey: string;
    execute: (invocation: OwnerCommandInvocation) => Promise<{ outcome: 'accepted' | 'rejected' }>;
  }): () => void {
    this.handlers.set(registration.commandKey, registration.execute);
    return () => {
      this.handlers.delete(registration.commandKey);
    };
  }

  async run(invocation: OwnerCommandInvocation): Promise<{ outcome: 'accepted' | 'rejected' }> {
    const handler = this.handlers.get(invocation.commandKey);
    if (!handler) throw new Error(`No owner command registered for '${invocation.commandKey}'`);
    return handler(invocation);
  }
}

const notificationWriter = {
  enqueueNotificationRequested: vi.fn(),
} as unknown as NotificationRequestedWriterPort;
const trigger = createActiveUsageTrigger({
  requiredActiveMs: 1_000,
  naturalBreakCredit: { idleDurationMs: 500 },
  protocolBreakCredit: { kind: 'Stand', minimumBreakMs: 500 },
});

function createComposition(
  idleSensor = new ControlledIdleSensor(),
  routineTrigger = trigger,
  definitionUpdatedAt = new Date().toISOString(),
) {
  const db = new RoutineDb(JSON.stringify(routineTrigger), definitionUpdatedAt);
  return {
    db,
    idleSensor,
    composed: composeRoutine({
      db,
      identityId: 'identity-1',
      notificationRequestedWriter: notificationWriter,
      idleSensor,
      interventionPolicy: {
        gentleDurationMs: 100,
        graceDurationMs: 100,
        guidedDurationMs: 100,
        strictEnabled: false,
      },
    }),
  };
}

function createDurableComposition(options: {
  readonly clock: { now: number };
  readonly routineTrigger: RoutineTrigger;
  readonly db?: RoutineDb;
  readonly activatedAt?: number;
  readonly enabled?: boolean;
  readonly compensationIntervalMs?: number;
  readonly routineId?: string;
}) {
  const activatedAt = options.activatedAt ?? options.clock.now;
  const definitionUpdatedAt = new Date(activatedAt).toISOString();
  const db =
    options.db ??
    new RoutineDb(JSON.stringify(options.routineTrigger), definitionUpdatedAt, {
      activatedAt: definitionUpdatedAt,
      enabled: options.enabled ?? true,
      routineId: options.routineId,
    });
  const composed = composeRoutine({
    db,
    identityId: 'identity-1',
    notificationRequestedWriter: notificationWriter,
    idleSensor: new ControlledIdleSensor(),
    durableLocalExecution: {
      now: () => options.clock.now,
      compensationIntervalMs: options.compensationIntervalMs ?? 3_600_000,
    },
  });
  return { db, composed };
}

async function activateProfile(composed: ReturnType<typeof composeRoutine>) {
  await composed.routineCommandPort.setProfileActive({
    identityId: 'identity-1',
    profileId: 'profile-1',
    active: true,
  });
}

async function createRealRoutineComposition(options: {
  readonly fixture: ReturnType<typeof createPowerSyncSqliteFixture>;
  readonly routineTrigger: RoutineTrigger;
  readonly clock: { now: number };
  readonly routineId?: string;
  readonly activatedAt?: number;
}) {
  const routineId = options.routineId ?? 'routine-real';
  const activatedAt = options.activatedAt ?? options.clock.now;
  const timestamp = new Date(activatedAt).toISOString();
  await options.fixture.db.execute(
    `INSERT INTO routine_definitions
       (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, 1, ?, ?)`,
    [
      routineId,
      'identity-1',
      'Real routine',
      'Real durable path.',
      JSON.stringify(options.routineTrigger),
      timestamp,
      timestamp,
      timestamp,
    ],
  );
  const composed = composeRoutine({
    db: options.fixture.db,
    identityId: 'identity-1',
    notificationRequestedWriter: createNotificationPowerSyncRepositories(options.fixture.db)
      .requestedWriter,
    idleSensor: new ControlledIdleSensor(),
    durableLocalExecution: { now: () => options.clock.now },
  });
  return { composed, routineId };
}

function readRoutineOutbox(fixture: ReturnType<typeof createPowerSyncSqliteFixture>) {
  return fixture.db.getAll<{
    id: string;
    idempotency_key: string;
    payload_json: string;
  }>('SELECT id, idempotency_key, payload_json FROM outbox_messages ORDER BY created_at, id');
}

describe('composeRoutine local Routine vertical slice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('projects durable ActiveUsage state and turns threshold due into InterventionRuntime truth', async () => {
    const { composed } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.now();

    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 1_000,
      generation: 1,
      thresholdSignaled: true,
    });
    const occurrenceKey = 'routine:routine-opaque:active-usage:1';
    expect(composed.interventionRuntime.getSnapshot(occurrenceKey)).toMatchObject({
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      state: 'Due',
      policy: { strictEnabled: false },
    });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          workflowKey: 'routine.intervention',
          occurrenceKey,
          content: expect.objectContaining({
            title: '例行提醒：Stand & Move',
            content: 'Take a short movement break.',
          }),
        }),
      }),
      expect.anything(),
    );
  });

  it('retries a failed occurrence write on a later flush instead of dropping the due fact', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.now();
    const occurrenceKey = 'routine:routine-opaque:active-usage:1';
    const execute = vi.spyOn(db, 'execute').mockRejectedValue(new Error('database is locked'));

    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await expect(composed.flushRoutineOccurrencePersistence()).rejects.toThrow(
      'database is locked',
    );
    expect(db.occurrence(occurrenceKey)).toBeNull();

    // The user cancelled the quit and the disk recovered. The retained write
    // must run again; draining an empty queue would silently lose the fact.
    execute.mockRestore();
    await composed.flushRoutineOccurrencePersistence();

    expect(db.occurrence(occurrenceKey)).toMatchObject({
      trigger_kind: 'ActiveUsage',
      resolution_state: 'Open',
    });
  });

  it('refreshes local ActiveUsage gates after profile deactivation', async () => {
    const { composed } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).not.toBeNull();

    const t0 = Date.now();
    composed.activeUsageRuntime.advance(asInstant(t0));
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: false,
    });
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));

    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      thresholdSignaled: false,
    });
    expect(
      composed.interventionRuntime.getSnapshot('routine:routine-opaque:active-usage:1'),
    ).toBeNull();
  });

  it('closes the exact due intervention when an explicit compatible protocol break satisfies the lane', async () => {
    const { composed } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.now();
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));

    const fact: ProtocolBreakCompletionFact = {
      factId: 'session-1:1:break:ShortBreak',
      identityId: 'identity-1',
      sessionId: 'session-1',
      protocolId: 'protocol-1',
      phaseKey: '1:break:ShortBreak',
      phaseId: 'break',
      phaseKind: 'ShortBreak',
      cycle: 1,
      breakStartedAt: asInstant(t0 + 1_000),
      completedAt: asInstant(t0 + 1_500),
      breakDurationMs: 500,
      capabilities: ['stand'],
    };

    expect(composed.protocolBreakCreditRuntime.creditBreak(fact).credited).toHaveLength(1);
    await composed.flushRoutineOccurrencePersistence();
    expect(
      composed.interventionRuntime.getSnapshot('routine:routine-opaque:active-usage:1'),
    ).toMatchObject({ state: 'Completed', completionReason: 'natural-stop' });
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      generation: 2,
      thresholdSignaled: false,
    });
  });

  it('closes an already-due intervention when a natural idle break satisfies the lane', async () => {
    const { composed, idleSensor } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.now();
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));

    composed.activityRuntime.start();
    composed.activeUsageRuntime.start();
    const idleAt = asInstant(t0 + 1_600);
    idleSensor.emitIdle({ at: idleAt, idleDurationMs: 600 });
    await composed.flushRoutineOccurrencePersistence();

    expect(
      composed.interventionRuntime.getSnapshot('routine:routine-opaque:active-usage:1'),
    ).toMatchObject({ state: 'Completed', completionReason: 'natural-stop' });
    expect(
      composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')?.generation,
    ).toBe(2);

    composed.activeUsageRuntime.stop();
    composed.activityRuntime.stop();
  });

  it('replays an open ActiveUsage occurrence after restart with its original business due time', async () => {
    const dueAt = Date.parse('2026-09-17T03:00:00.000Z');
    const { composed, db } = createComposition();
    const occurrenceKey = 'routine:routine-opaque:active-usage:3';
    db.seedOccurrence({
      occurrenceKey,
      triggerKind: 'ActiveUsage',
      sourceRevision: '3',
      becameDueAt: dueAt,
      resolutionState: 'Open',
    });

    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 1_000,
      generation: 3,
      thresholdSignaled: false,
    });

    // The first advance establishes the local clock; the next tick replays the
    // already-due generation instead of allocating generation 1 again.
    composed.activeUsageRuntime.advance(asInstant(dueAt + 10_000));
    composed.activeUsageRuntime.advance(asInstant(dueAt + 10_001));
    await composed.flushRoutineOccurrencePersistence();

    expect(composed.interventionRuntime.getSnapshot(occurrenceKey)).toMatchObject({
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      dueAt,
      state: 'Due',
    });
    expect(db.occurrence(occurrenceKey)).toMatchObject({
      trigger_kind: 'ActiveUsage',
      became_due_at: new Date(dueAt).toISOString(),
      resolution_state: 'Open',
    });
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      generation: 3,
      thresholdSignaled: true,
    });
  });

  it('keeps profile-activation Elapsed on the Desktop local runtime', async () => {
    const t0 = Date.parse('2026-09-17T04:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    try {
      const elapsedTrigger = createElapsedTrigger({
        durationMs: 1_000,
        anchor: 'profile-activation',
      });
      const { composed, db } = createComposition(
        new ControlledIdleSensor(),
        elapsedTrigger,
        new Date(t0).toISOString(),
      );

      await composed.routineCommandPort.setProfileActive({
        identityId: 'identity-1',
        profileId: 'profile-1',
        active: true,
        at: t0,
      });
      composed.elapsedRuntime.advance(asInstant(t0 + 999));
      expect(composed.interventionRuntime.listActive()).toEqual([]);

      composed.elapsedRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();

      const occurrenceKey = `routine:routine-opaque:elapsed:profile-${t0}:1`;
      expect(composed.elapsedRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
        anchorAt: t0,
        anchorRevision: `profile-${t0}`,
        generation: 1,
        thresholdSignaled: true,
      });
      expect(composed.interventionRuntime.getSnapshot(occurrenceKey)).toMatchObject({
        identityId: 'identity-1',
        routineId: 'routine-opaque',
        state: 'Due',
        dueAt: t0 + 1_000,
      });
      expect(db.occurrence(occurrenceKey)).toMatchObject({
        trigger_kind: 'Elapsed',
        scheduled_for: null,
        source_revision: `profile-${t0}`,
        resolution_state: 'Open',
      });
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms profile-activation Elapsed after a desktop notification completion', async () => {
    const t0 = Date.parse('2026-09-17T06:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    try {
      const elapsedTrigger = createElapsedTrigger({
        durationMs: 1_000,
        anchor: 'profile-activation',
      });
      const { composed, db } = createComposition(
        new ControlledIdleSensor(),
        elapsedTrigger,
        new Date(t0).toISOString(),
      );
      await composed.routineCommandPort.setProfileActive({
        identityId: 'identity-1',
        profileId: 'profile-1',
        active: true,
        at: t0,
      });

      composed.elapsedRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
      const firstOccurrenceKey = `routine:routine-opaque:elapsed:profile-${t0}:1`;

      // Desktop custom-notification "complete" -> EXECUTE_ACTION -> owner command.
      const registry = new RecordingOwnerCommandRegistry();
      registerRoutineNotificationOwnerCommands(
        registry as unknown as RoutineNotificationOwnerCommandRegistry,
        composed.routineCommandPort,
      );
      vi.setSystemTime(t0 + 1_500);
      await expect(
        registry.run({
          identityId: 'identity-1',
          notificationId: 'notification-1',
          workflowKey: 'routine.intervention',
          actionKey: 'complete',
          owner: { type: 'routine-occurrence', id: firstOccurrenceKey },
          commandKey: 'routine.complete',
          input: { routineId: 'routine-opaque', occurrenceKey: firstOccurrenceKey },
          idempotencyKey: 'notification:notification-1:action:complete',
        }),
      ).resolves.toMatchObject({ outcome: 'accepted' });

      expect(composed.elapsedRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
        generation: 2,
        thresholdSignaled: false,
      });

      // Re-registration restores the live (re-armed) snapshot, not the fired flag.
      await composed.refreshLocalRoutineRegistrations();
      expect(composed.elapsedRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
        generation: 2,
        thresholdSignaled: false,
      });

      composed.elapsedRuntime.advance(asInstant(t0 + 2_000));
      await composed.flushRoutineOccurrencePersistence();

      const secondOccurrenceKey = `routine:routine-opaque:elapsed:profile-${t0}:2`;
      expect(composed.interventionRuntime.getSnapshot(secondOccurrenceKey)).toMatchObject({
        identityId: 'identity-1',
        routineId: 'routine-opaque',
        state: 'Due',
        dueAt: t0 + 2_000,
      });
      expect(db.occurrence(secondOccurrenceKey)).toMatchObject({
        trigger_kind: 'Elapsed',
        resolution_state: 'Open',
      });
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-presents the same ActiveUsage occurrence at snooze expiry instead of going silent', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.parse('2026-09-17T03:00:00.000Z');
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    const occurrenceKey = 'routine:routine-opaque:active-usage:1';
    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(writerFn).toHaveBeenCalledTimes(1);
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      generation: 1,
      thresholdSignaled: true,
    });

    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'snooze-active-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey,
      action: 'snooze',
      snoozeDurationMs: 60_000,
      at: t0 + 1_100,
    });

    // The presented intervention window snoozes with the same duration
    // instead of continuing to escalate (audit zone 5 finding 08).
    expect(composed.interventionRuntime.getSnapshot(occurrenceKey)).toMatchObject({
      state: 'Snoozed',
      snoozeUntil: t0 + 1_100 + 60_000,
    });

    // Still snoozed: the override blocks accumulation and re-presentation.
    composed.activeUsageRuntime.advance(asInstant(t0 + 30_000));
    await composed.flushRoutineOccurrencePersistence();
    expect(writerFn).toHaveBeenCalledTimes(1);

    // After the override expires the SAME generation re-fires; no new item.
    composed.activeUsageRuntime.advance(asInstant(t0 + 62_000));
    await composed.flushRoutineOccurrencePersistence();
    expect(writerFn).toHaveBeenCalledTimes(2);
    expect(db.occurrenceCount()).toBe(1);
    expect(db.occurrence(occurrenceKey)).toMatchObject({ resolution_state: 'Open' });
    const presented = writerFn.mock.calls[1][0] as {
      envelope: { occurrenceKey: string };
    };
    expect(presented.envelope.occurrenceKey).toBe(`${occurrenceKey}:snooze:${t0 + 61_100}`);
  });

  it('advances the ActiveUsage generation after skip so the next round still fires', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.parse('2026-09-17T03:00:00.000Z');
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(writerFn).toHaveBeenCalledTimes(1);
    const firstKey = 'routine:routine-opaque:active-usage:1';

    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'skip-active-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: firstKey,
      action: 'skip',
      at: t0 + 1_100,
    });
    await composed.flushRoutineOccurrencePersistence();

    expect(db.occurrence(firstKey)).toMatchObject({ resolution_state: 'Skipped' });
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      generation: 2,
      thresholdSignaled: false,
    });

    // The next generation restarts timing and can fire again.
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_100));
    composed.activeUsageRuntime.advance(asInstant(t0 + 2_100));
    await composed.flushRoutineOccurrencePersistence();
    expect(writerFn).toHaveBeenCalledTimes(2);
    const secondKey = 'routine:routine-opaque:active-usage:2';
    expect(db.occurrence(secondKey)).toMatchObject({ resolution_state: 'Open' });
  });

  it('does not double-reset nor skip the next ActiveUsage round on a cross-surface duplicate completion', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.parse('2026-09-17T03:00:00.000Z');
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;
    const firstKey = 'routine:routine-opaque:active-usage:1';

    // First completion from the desktop notification path.
    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'complete-notification-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: firstKey,
      action: 'complete',
      at: t0 + 1_100,
    });
    // Same occurrence completed again from the still-open InterventionWindow
    // with a different commandId. This is a replay, not a second transition.
    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'complete-intervention-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: firstKey,
      action: 'complete',
      at: t0 + 1_200,
    });
    await composed.flushRoutineOccurrencePersistence();

    // The already-presented intervention window converges with the response
    // instead of continuing to escalate (audit zone 5 finding 08).
    expect(composed.interventionRuntime.getSnapshot(firstKey)).toMatchObject({
      state: 'Completed',
      completionReason: 'explicit-complete',
    });
    expect(composed.interventionRuntime.listActive()).toEqual([]);

    // Exactly one generation advance, no double reset.
    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      generation: 2,
      thresholdSignaled: false,
    });

    // The next round must be generation 2, not a skipped generation 3.
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_200));
    composed.activeUsageRuntime.advance(asInstant(t0 + 2_200));
    await composed.flushRoutineOccurrencePersistence();
    expect(writerFn).toHaveBeenCalledTimes(2);
    const secondKey = 'routine:routine-opaque:active-usage:2';
    expect(db.occurrence(secondKey)).toMatchObject({ resolution_state: 'Open' });
  });

  it('reconciles a remote ActiveUsage completion into the next generation and withdraws the stale presentation', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.parse('2026-09-17T03:00:00.000Z');
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    const firstKey = 'routine:routine-opaque:active-usage:1';
    expect(composed.interventionRuntime.getSnapshot(firstKey)).toMatchObject({ state: 'Due' });

    // Host A completed the same generation and the terminal fact synced here.
    db.markResolved(firstKey, 'Satisfied', t0 + 1_500);
    await composed.refreshLocalRoutineRegistrations();

    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      generation: 2,
      thresholdSignaled: false,
    });
    expect(composed.interventionRuntime.getSnapshot(firstKey)).toMatchObject({
      state: 'Dismissed',
    });
    expect(composed.interventionRuntime.listActive()).toEqual([]);
  });

  it('advances ActiveUsage when the threshold finds the generation already completed remotely', async () => {
    const { composed, db } = createComposition();
    await composed.routineCommandPort.setProfileActive({
      identityId: 'identity-1',
      profileId: 'profile-1',
      active: true,
    });
    const t0 = Date.parse('2026-09-17T03:00:00.000Z');
    composed.activeUsageRuntime.advance(asInstant(t0));
    composed.activeUsageRuntime.advance(asInstant(t0 + 500));

    const firstKey = 'routine:routine-opaque:active-usage:1';
    db.seedOccurrence({
      occurrenceKey: firstKey,
      triggerKind: 'ActiveUsage',
      sourceRevision: '1',
      becameDueAt: t0,
      resolutionState: 'Satisfied',
      resolvedAt: t0 + 600,
    });

    composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    expect(composed.activeUsageRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
      accumulatedActiveMs: 0,
      generation: 2,
      thresholdSignaled: false,
    });
    expect(notificationWriter.enqueueNotificationRequested).not.toHaveBeenCalled();
    expect(db.occurrence(firstKey)).toMatchObject({ resolution_state: 'Satisfied' });
  });

  it('re-presents the same profile-activation Elapsed at snooze expiry', async () => {
    const t0 = Date.parse('2026-09-17T06:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    try {
      const elapsedTrigger = createElapsedTrigger({
        durationMs: 1_000,
        anchor: 'profile-activation',
      });
      const { composed, db } = createComposition(
        new ControlledIdleSensor(),
        elapsedTrigger,
        new Date(t0).toISOString(),
      );
      await composed.routineCommandPort.setProfileActive({
        identityId: 'identity-1',
        profileId: 'profile-1',
        active: true,
        at: t0,
      });
      composed.elapsedRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();

      const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
        typeof vi.fn
      >;
      expect(writerFn).toHaveBeenCalledTimes(1);
      const occurrenceKey = `routine:routine-opaque:elapsed:profile-${t0}:1`;

      await composed.routineCommandPort.respondToOccurrence({
        commandId: 'snooze-elapsed-1',
        identityId: 'identity-1',
        routineId: 'routine-opaque',
        occurrenceKey,
        action: 'snooze',
        snoozeDurationMs: 60_000,
        at: t0 + 1_100,
      });

      composed.elapsedRuntime.advance(asInstant(t0 + 30_000));
      await composed.flushRoutineOccurrencePersistence();
      expect(writerFn).toHaveBeenCalledTimes(1);

      composed.elapsedRuntime.advance(asInstant(t0 + 62_000));
      await composed.flushRoutineOccurrencePersistence();
      expect(writerFn).toHaveBeenCalledTimes(2);
      expect(db.occurrenceCount()).toBe(1);
      expect(db.occurrence(occurrenceKey)).toMatchObject({ resolution_state: 'Open' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances profile-activation Elapsed after skip so the next reminder still fires', async () => {
    const t0 = Date.parse('2026-09-17T06:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    try {
      const elapsedTrigger = createElapsedTrigger({
        durationMs: 1_000,
        anchor: 'profile-activation',
      });
      const { composed, db } = createComposition(
        new ControlledIdleSensor(),
        elapsedTrigger,
        new Date(t0).toISOString(),
      );
      await composed.routineCommandPort.setProfileActive({
        identityId: 'identity-1',
        profileId: 'profile-1',
        active: true,
        at: t0,
      });
      composed.elapsedRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();

      const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
        typeof vi.fn
      >;
      const firstKey = `routine:routine-opaque:elapsed:profile-${t0}:1`;

      await composed.routineCommandPort.respondToOccurrence({
        commandId: 'skip-elapsed-1',
        identityId: 'identity-1',
        routineId: 'routine-opaque',
        occurrenceKey: firstKey,
        action: 'skip',
        at: t0 + 1_100,
      });
      await composed.flushRoutineOccurrencePersistence();

      expect(db.occurrence(firstKey)).toMatchObject({ resolution_state: 'Skipped' });
      expect(composed.elapsedRuntime.getSnapshot('identity-1', 'routine-opaque')).toMatchObject({
        generation: 2,
        thresholdSignaled: false,
      });

      composed.elapsedRuntime.advance(asInstant(t0 + 2_000));
      await composed.flushRoutineOccurrencePersistence();
      expect(writerFn).toHaveBeenCalledTimes(2);
      const secondKey = `routine:routine-opaque:elapsed:profile-${t0}:2`;
      expect(db.occurrence(secondKey)).toMatchObject({ resolution_state: 'Open' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['routine-activation', 'last-satisfied'] as const)(
    'generates Elapsed(%s) on Desktop without execution configuration',
    async (anchor) => {
      vi.useFakeTimers();
      const t0 = Date.parse('2026-09-17T05:00:00.000Z');
      vi.setSystemTime(t0);
      const { composed, db } = createComposition(
        new ControlledIdleSensor(),
        createElapsedTrigger({ durationMs: 1_000, anchor }),
        new Date(t0).toISOString(),
      );
      try {
        expect(composed.durableLocalRuntime).not.toBeNull();
        await activateProfile(composed);
        expect(composed.elapsedRuntime.getSnapshot('identity-1', 'routine-opaque')).toBeNull();
        expect(notificationWriter.enqueueNotificationRequested).not.toHaveBeenCalled();
        vi.setSystemTime(t0 + 1_000);
        await composed.durableLocalRuntime.advance();
        expect(db.occurrenceCount()).toBe(1);
        expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
        await composed.durableLocalRuntime.advance();
        expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
      } finally {
        composed.durableLocalRuntime?.stop();
        vi.useRealTimers();
      }
    },
  );
});

describe('composeRoutine default desktop Elapsed/WallClock execution', () => {
  const T0 = Date.parse('2026-09-17T04:00:00.000Z');
  const elapsed = () => createElapsedTrigger({ durationMs: 1_000, anchor: 'last-satisfied' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('generates WallClock reminders with no execution configuration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { composed, db } = createComposition(
      new ControlledIdleSensor(),
      createWallClockTrigger({
        localTime: '04:01',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-17', frequency: 'daily' },
      }),
      new Date(T0).toISOString(),
    );
    try {
      expect(composed.durableLocalRuntime).not.toBeNull();
      await activateProfile(composed);
      expect(notificationWriter.enqueueNotificationRequested).not.toHaveBeenCalled();
      vi.setSystemTime(T0 + 60_000);
      await composed.durableLocalRuntime.advance();
      expect(db.occurrenceCount()).toBe(1);
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    } finally {
      composed.durableLocalRuntime?.stop();
      vi.useRealTimers();
    }
  });

  it('materializes durable last-satisfied Elapsed locally and re-arms across offline completions', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: elapsed(),
      activatedAt: T0,
    });
    await activateProfile(composed);
    expect(db.occurrenceCount()).toBe(0);

    clock.now = T0 + 1_000;
    await composed.durableLocalRuntime!.advance();
    expect(db.occurrenceCount()).toBe(1);
    const firstKey = db.occurrenceKeys()[0];
    expect(db.occurrence(firstKey)).toMatchObject({
      trigger_kind: 'Elapsed',
      resolution_state: 'Open',
    });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);

    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'complete-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: firstKey,
      action: 'complete',
      at: T0 + 1_100,
    });
    expect(db.occurrence(firstKey)).toMatchObject({ resolution_state: 'Satisfied' });

    clock.now = T0 + 2_100;
    await composed.durableLocalRuntime!.advance();
    expect(db.occurrenceCount()).toBe(2);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
  });

  it('re-presents consumed Elapsed reminders on wake and restart while awaiting completion', async () => {
    for (const routineId of ['elapsed-eyes', 'elapsed-movement']) {
      vi.clearAllMocks();
      const clock = { now: T0 };
      const interval = 50 * 60_000;
      const trigger = createElapsedTrigger({ durationMs: interval, anchor: 'last-satisfied' });
      const first = createDurableComposition({
        clock,
        routineTrigger: trigger,
        activatedAt: T0,
        routineId,
      });
      await activateProfile(first.composed);
      clock.now = T0 + interval;
      await first.composed.durableLocalRuntime!.advance();
      const key = first.db.occurrenceKeys()[0]!;
      // Delivery consumed the request without a completion or a retained notification.
      // The Owner reader cannot synthesize attention when Notification has no rows.
      expect(
        await first.composed.notificationAttentionReader({
          identityId: 'identity-1',
          notifications: [],
          now: clock.now,
        }),
      ).toEqual(new Map());
      const beforeWake = await first.composed.routineQueryPort.getUpcomingOccurrences(
        'identity-1',
        {
          start: clock.now,
          end: clock.now + 2 * interval,
          limit: 10,
          includeElapsed: true,
        },
      );
      expect(beforeWake.occurrences[0]).toMatchObject({
        occurrenceAt: T0 + interval,
        timingStatus: 'awaiting-completion',
      });
      clock.now = T0 + 5 * interval;
      await first.composed.durableLocalRuntime!.wake();
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
      const retry = vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls[1]![0];
      expect(retry.envelope.occurrenceKey).toBe(`${key}:retry:${clock.now}`);
      expect(first.db.occurrenceCount()).toBe(1);
      expect(first.db.occurrence(key)).toMatchObject({ resolution_state: 'Open' });
      const upcoming = await first.composed.routineQueryPort.getUpcomingOccurrences('identity-1', {
        start: clock.now,
        end: clock.now + 2 * interval,
        limit: 10,
        includeElapsed: true,
      });
      expect(upcoming.occurrences[0]).toMatchObject({
        occurrenceAt: T0 + interval,
        timingStatus: 'awaiting-completion',
      });
      const restarted = createDurableComposition({
        clock,
        routineTrigger: trigger,
        db: first.db,
        routineId,
      });
      await activateProfile(restarted.composed);
      expect(
        vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls.at(-1)![0].envelope
          .idempotencyKey,
      ).toBe(retry.envelope.idempotencyKey);
      clock.now += interval;
      await restarted.composed.durableLocalRuntime!.wake();
      const afterRestart = await restarted.composed.routineQueryPort.getUpcomingOccurrences(
        'identity-1',
        {
          start: clock.now,
          end: clock.now + 2 * interval,
          limit: 10,
          includeElapsed: true,
        },
      );
      expect(afterRestart.occurrences[0]).toMatchObject({
        occurrenceAt: T0 + interval,
        timingStatus: 'awaiting-completion',
      });
      expect(
        vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls.at(-1)![0].envelope
          .occurrenceKey,
      ).toBe(`${key}:retry:${clock.now}`);
      expect(first.db.occurrenceCount()).toBe(1);
      // A completion arriving through sync is terminal truth for every retry.
      const requestsBeforeSync = vi.mocked(notificationWriter.enqueueNotificationRequested).mock
        .calls.length;
      first.db.markResolved(key, 'Satisfied', clock.now);
      await restarted.composed.durableLocalRuntime!.wake();
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(
        requestsBeforeSync,
      );
      clock.now += interval;
      await restarted.composed.durableLocalRuntime!.advance();
      expect(first.db.occurrenceCount()).toBe(2);
      expect(first.db.occurrence(key)).toMatchObject({ resolution_state: 'Satisfied' });
    }
  });

  it('replays the same notification identity after restart without creating a second business item', async () => {
    const clock = { now: T0 };
    const trigger = elapsed();
    const first = createDurableComposition({ clock, routineTrigger: trigger, activatedAt: T0 });
    await activateProfile(first.composed);
    clock.now = T0 + 1_000;
    await first.composed.durableLocalRuntime!.advance();
    expect(first.db.occurrenceCount()).toBe(1);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    const key = first.db.occurrenceKeys()[0];

    clock.now = T0 + 1_500;
    const restarted = createDurableComposition({
      clock,
      routineTrigger: trigger,
      activatedAt: T0,
      db: first.db,
    });
    await activateProfile(restarted.composed);
    await restarted.composed.durableLocalRuntime!.advance();

    expect(restarted.db.occurrenceCount()).toBe(1);
    expect(restarted.db.occurrence(key)).toMatchObject({ resolution_state: 'Open' });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls;
    expect(calls[1]![0].envelope.idempotencyKey).toBe(calls[0]![0].envelope.idempotencyKey);
  });

  it('recovers a current-plan Open occurrence during cutover and retries without a second business item', async () => {
    const clock = { now: T0 };
    const trigger = elapsed();
    const revision = computeRoutineScheduleRevision({ trigger, activatedAt: T0 });
    const key = `routine:routine-opaque:elapsed:revision-${encodeURIComponent(revision)}:activation-${T0}:1`;
    const db = new RoutineDb(JSON.stringify(trigger), new Date(T0).toISOString(), {
      activatedAt: new Date(T0).toISOString(),
    });
    db.seedOccurrence({
      occurrenceKey: key,
      triggerKind: 'Elapsed',
      sourceRevision: '1',
      becameDueAt: T0,
      resolutionState: 'Open',
    });

    const { composed } = createDurableComposition({
      clock,
      routineTrigger: trigger,
      activatedAt: T0,
      db,
    });
    await activateProfile(composed);
    clock.now = T0 + 5_000;
    await composed.durableLocalRuntime!.advance();

    // Retain the business fact, but restore local presentation at the latest slot.
    expect(db.occurrenceCount()).toBe(1);
    expect(db.occurrence(key)).toMatchObject({ resolution_state: 'Open' });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls[1]![0].envelope
        .occurrenceKey,
    ).toBe(`${key}:retry:${clock.now}`);
  });

  it('presents a not-yet-due legacy occurrence once it falls due instead of dropping it', async () => {
    const clock = { now: T0 };
    const wallClock = createWallClockTrigger({
      localTime: '09:00',
      timeZone: 'UTC',
      recurrence: { startDate: '2026-09-14', frequency: 'daily', interval: 1 },
    });
    const firstDue = Date.parse('2026-09-17T09:00:00.000Z');
    const db = new RoutineDb(JSON.stringify(wallClock), new Date(T0).toISOString(), {
      activatedAt: new Date(T0).toISOString(),
    });
    // The retired cloud projection persisted a future occurrence that it never
    // delivered. Cutover must not treat that row as an already-presented item.
    db.seedOccurrence({
      occurrenceKey: `routine:routine-opaque:oc:${firstDue}`,
      triggerKind: 'WallClock',
      sourceRevision: '1',
      becameDueAt: firstDue,
      resolutionState: 'Open',
    });

    const { composed } = createDurableComposition({
      clock,
      routineTrigger: wallClock,
      activatedAt: T0,
      db,
    });
    await activateProfile(composed);
    await composed.durableLocalRuntime!.advance();
    expect(notificationWriter.enqueueNotificationRequested).not.toHaveBeenCalled();

    clock.now = firstDue;
    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;
    writerFn.mockRejectedValueOnce(new Error('notification store offline'));
    await expect(composed.durableLocalRuntime!.advance()).rejects.toThrow(
      'notification store offline',
    );
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);

    await composed.durableLocalRuntime!.advance();

    // One business row, adopted in place, with exactly one local reminder.
    expect(db.occurrenceCount()).toBe(1);
    expect(db.occurrence(`routine:routine-opaque:oc:${firstDue}`)).toMatchObject({
      resolution_state: 'Open',
    });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
  });

  it('presents an overdue legacy Elapsed fact on its current slot only once per instant', async () => {
    const clock = { now: T0 };
    const routineTrigger = createElapsedTrigger({ durationMs: 1_000, anchor: 'last-satisfied' });
    const revision = computeRoutineScheduleRevision({ trigger: routineTrigger, activatedAt: T0 });
    const key = `routine:routine-opaque:elapsed:revision-${encodeURIComponent(revision)}:activation-${T0}:1`;
    const db = new RoutineDb(JSON.stringify(routineTrigger), new Date(T0).toISOString(), {
      activatedAt: new Date(T0).toISOString(),
    });
    db.seedOccurrence({
      occurrenceKey: key,
      triggerKind: 'Elapsed',
      sourceRevision: '1',
      becameDueAt: T0 + 1_000,
      resolutionState: 'Open',
    });
    const { composed } = createDurableComposition({
      clock,
      routineTrigger,
      activatedAt: T0,
      db,
    });
    await activateProfile(composed);

    clock.now = T0 + 5_000;
    // Startup refresh and the durable runtime start scan the same instant. The
    // legacy Open fact must use the current presentation slot in both scans.
    await composed.refreshLocalRoutineRegistrations();
    await composed.durableLocalRuntime!.advance();

    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(notificationWriter.enqueueNotificationRequested).mock.calls[0]![0].envelope
        .occurrenceKey,
    ).toBe(`${key}:retry:${T0 + 5_000}`);
    expect(db.occurrenceCount()).toBe(1);
  });

  it('recovers two legacy routines whose exact terminal keys blocked regeneration', async () => {
    // The two production routines named by the design (§6) are replicated with
    // their real ids; no production database is read or modified.
    for (const routineId of [
      '23dfbd80-761f-487a-9663-bcaf6105cf56',
      '91eddc89-c9ca-409f-a2b8-4c548071704c',
    ]) {
      vi.clearAllMocks();
      const clock = { now: T0 };
      const routineTrigger = elapsed();
      const first = createDurableComposition({
        clock,
        routineTrigger,
        activatedAt: T0,
        routineId,
      });
      await activateProfile(first.composed);
      clock.now = T0 + 1_000;
      await first.composed.durableLocalRuntime!.advance();
      expect(first.db.occurrenceCount()).toBe(1);
      const terminalKey = first.db.occurrenceKeys()[0]!;

      // The retired cloud lane left a terminal fact under exactly the key this
      // calculator derives; that collision is what wedged both legacy routines.
      first.db.markResolved(terminalKey, 'Satisfied', T0 + 1_000);
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);

      clock.now = T0 + 2_000;
      const restarted = createDurableComposition({
        clock,
        routineTrigger,
        activatedAt: T0,
        db: first.db,
        routineId,
      });
      await activateProfile(restarted.composed);
      await restarted.composed.durableLocalRuntime!.advance();

      // Restart-safe regeneration: a distinct next occurrence, not a stuck key.
      expect(restarted.db.occurrenceCount()).toBe(2);
      expect(restarted.db.occurrence(terminalKey)).toMatchObject({
        resolution_state: 'Satisfied',
      });
      const fresh = restarted.db.occurrenceKeys().find((key) => key !== terminalKey);
      expect(restarted.db.occurrence(fresh!)).toMatchObject({ resolution_state: 'Open' });
      expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(2);
    }
  });

  it('rolls back the occurrence when the atomic requested intent fails, then retries once', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: elapsed(),
      activatedAt: T0,
    });
    await activateProfile(composed);
    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;
    writerFn.mockRejectedValueOnce(new Error('notification store offline'));

    clock.now = T0 + 1_000;
    await expect(composed.durableLocalRuntime!.advance()).rejects.toThrow(
      'notification store offline',
    );
    expect(db.occurrenceCount()).toBe(0);
    expect(writerFn).toHaveBeenCalledTimes(1);

    await composed.durableLocalRuntime!.advance();
    expect(db.occurrenceCount()).toBe(1);
    expect(writerFn).toHaveBeenCalledTimes(2);
  });

  it('re-presents the same business occurrence at snooze expiry without creating a second item', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: elapsed(),
      activatedAt: T0,
    });
    await activateProfile(composed);
    clock.now = T0 + 1_000;
    await composed.durableLocalRuntime!.advance();
    const key = db.occurrenceKeys()[0];
    const writerFn = notificationWriter.enqueueNotificationRequested as unknown as ReturnType<
      typeof vi.fn
    >;

    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'snooze-1',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: key,
      action: 'snooze',
      snoozeDurationMs: 60_000,
      at: T0 + 1_100,
    });

    clock.now = T0 + 30_000;
    await composed.durableLocalRuntime!.advance();
    expect(writerFn).toHaveBeenCalledTimes(1);

    clock.now = T0 + 61_100;
    await composed.durableLocalRuntime!.advance();
    expect(writerFn).toHaveBeenCalledTimes(2);
    expect(db.occurrenceCount()).toBe(1);
    expect(db.occurrence(key)).toMatchObject({ resolution_state: 'Open' });
    const presented = writerFn.mock.calls[1][0] as {
      envelope: { occurrenceKey: string; actions: readonly unknown[] };
    };
    expect(presented.envelope.occurrenceKey).toBe(`${key}:snooze:${T0 + 61_100}`);
  });

  it('stops generating when the routine is disabled', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: elapsed(),
      activatedAt: T0,
    });
    await activateProfile(composed);
    clock.now = T0 + 1_000;
    await composed.durableLocalRuntime!.advance();
    const key = db.occurrenceKeys()[0];
    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'complete-disable',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: key,
      action: 'complete',
      at: T0 + 1_100,
    });

    db.setDefinitionEnabled(false);
    clock.now = T0 + 2_100;
    await composed.refreshLocalRoutineRegistrations();

    expect(db.occurrenceCount()).toBe(1);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect completed work when the device clock moves backwards', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: elapsed(),
      activatedAt: T0,
    });
    await activateProfile(composed);
    clock.now = T0 + 1_000;
    await composed.durableLocalRuntime!.advance();
    const key = db.occurrenceKeys()[0];
    await composed.routineCommandPort.respondToOccurrence({
      commandId: 'complete-backwards',
      identityId: 'identity-1',
      routineId: 'routine-opaque',
      occurrenceKey: key,
      action: 'complete',
      at: T0 + 1_100,
    });

    clock.now = T0 - 120_000;
    await composed.refreshLocalRoutineRegistrations();

    expect(db.occurrence(key)).toMatchObject({ resolution_state: 'Satisfied' });
    expect(db.occurrenceCount()).toBe(1);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
  });

  it('materializes only the most recent missed WallClock occurrence after a forward clock jump', async () => {
    const clock = { now: T0 };
    const wallClock = createWallClockTrigger({
      localTime: '09:00',
      timeZone: 'UTC',
      recurrence: { startDate: '2026-09-14', frequency: 'daily', interval: 1 },
    });
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: wallClock,
      activatedAt: T0,
    });
    await activateProfile(composed);
    expect(db.occurrenceCount()).toBe(0);

    clock.now = T0 + 3 * 24 * 60 * 60 * 1_000;
    await composed.durableLocalRuntime!.advance();
    expect(db.occurrenceCount()).toBe(1);
    const key = db.occurrenceKeys()[0];
    expect(db.occurrence(key)).toMatchObject({
      trigger_kind: 'WallClock',
      became_due_at: '2026-09-19T09:00:00.000Z',
      resolution_state: 'Open',
    });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);

    await composed.durableLocalRuntime!.advance();
    expect(db.occurrenceCount()).toBe(1);
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
  });

  it('keeps the original ActiveUsage lane working while durable takeover is enabled', async () => {
    const clock = { now: T0 };
    const { composed, db } = createDurableComposition({
      clock,
      routineTrigger: trigger,
      activatedAt: T0,
    });
    await activateProfile(composed);

    composed.activeUsageRuntime.advance(asInstant(T0));
    composed.activeUsageRuntime.advance(asInstant(T0 + 1_000));
    await composed.flushRoutineOccurrencePersistence();

    const occurrenceKey = 'routine:routine-opaque:active-usage:1';
    expect(composed.interventionRuntime.getSnapshot(occurrenceKey)).toMatchObject({
      state: 'Due',
    });
    expect(notificationWriter.enqueueNotificationRequested).toHaveBeenCalledTimes(1);
    expect(db.occurrence(occurrenceKey)).toMatchObject({ resolution_state: 'Open' });
    expect(db.occurrenceCount()).toBe(1);
    expect(composed.durableLocalRuntime).not.toBeNull();
  });
});

describe('composeRoutine real NotificationRequested persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists a second ActiveUsage notification row at snooze expiry with a distinct display key', async () => {
    const fixture = createPowerSyncSqliteFixture();
    const t0 = Date.parse('2026-09-21T08:00:00.000Z');
    try {
      const { composed, routineId } = await createRealRoutineComposition({
        fixture,
        routineTrigger: createActiveUsageTrigger({ requiredActiveMs: 1_000 }),
        clock: { now: t0 },
      });
      await composed.refreshLocalRoutineRegistrations();
      composed.activeUsageRuntime.advance(asInstant(t0));
      composed.activeUsageRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();

      const occurrenceKey = `routine:${routineId}:active-usage:1`;
      expect(await readRoutineOutbox(fixture)).toHaveLength(1);

      await composed.routineCommandPort.respondToOccurrence({
        commandId: 'snooze-real-active-1',
        identityId: 'identity-1',
        routineId,
        occurrenceKey,
        action: 'snooze',
        snoozeDurationMs: 60_000,
        at: t0 + 1_100,
      });
      composed.activeUsageRuntime.advance(asInstant(t0 + 62_000));
      await composed.flushRoutineOccurrencePersistence();

      const rows = await readRoutineOutbox(fixture);
      expect(rows).toHaveLength(2);
      const payloads = rows.map(
        (row) => JSON.parse(row.payload_json) as { occurrenceKey: string; idempotencyKey: string },
      );
      expect(payloads.map((payload) => payload.occurrenceKey)).toContain(occurrenceKey);
      const rePresentation = payloads.find((payload) => payload.occurrenceKey !== occurrenceKey);
      expect(rePresentation?.occurrenceKey).toBe(`${occurrenceKey}:snooze:${t0 + 61_100}`);
      expect(new Set(payloads.map((payload) => payload.idempotencyKey)).size).toBe(2);
      expect(
        rows.some((row) => row.idempotency_key.includes(`${occurrenceKey}:snooze:${t0 + 61_100}`)),
      ).toBe(true);
      expect(
        await fixture.db.getAll<{ occurrence_key: string }>(
          'SELECT occurrence_key FROM routine_occurrences',
        ),
      ).toEqual([{ occurrence_key: occurrenceKey }]);
    } finally {
      fixture.close();
    }
  });

  it('persists a second profile Elapsed notification row at snooze expiry with a distinct display key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fixture = createPowerSyncSqliteFixture();
    const t0 = Date.parse('2026-09-21T10:00:00.000Z');
    vi.setSystemTime(t0);
    try {
      const { composed, routineId } = await createRealRoutineComposition({
        fixture,
        routineTrigger: createElapsedTrigger({ durationMs: 1_000, anchor: 'profile-activation' }),
        clock: { now: t0 },
      });
      await composed.refreshLocalRoutineRegistrations();
      composed.elapsedRuntime.advance(asInstant(t0 + 1_000));
      await composed.flushRoutineOccurrencePersistence();

      const occurrenceKey = `routine:${routineId}:elapsed:profile-${t0}:1`;
      expect(await readRoutineOutbox(fixture)).toHaveLength(1);

      await composed.routineCommandPort.respondToOccurrence({
        commandId: 'snooze-real-elapsed-1',
        identityId: 'identity-1',
        routineId,
        occurrenceKey,
        action: 'snooze',
        snoozeDurationMs: 60_000,
        at: t0 + 1_100,
      });
      composed.elapsedRuntime.advance(asInstant(t0 + 62_000));
      await composed.flushRoutineOccurrencePersistence();

      const rows = await readRoutineOutbox(fixture);
      expect(rows).toHaveLength(2);
      const payloads = rows.map(
        (row) => JSON.parse(row.payload_json) as { occurrenceKey: string; idempotencyKey: string },
      );
      expect(payloads.map((payload) => payload.occurrenceKey)).toContain(occurrenceKey);
      expect(payloads.map((payload) => payload.occurrenceKey)).toContain(
        `${occurrenceKey}:snooze:${t0 + 61_100}`,
      );
      expect(new Set(payloads.map((payload) => payload.idempotencyKey)).size).toBe(2);
      expect(
        await fixture.db.getAll<{ occurrence_key: string }>(
          'SELECT occurrence_key FROM routine_occurrences',
        ),
      ).toEqual([{ occurrence_key: occurrenceKey }]);
    } finally {
      fixture.close();
      vi.useRealTimers();
    }
  });

  it('emits one Elapsed request when startup refresh and runtime start scan the same offline instant', async () => {
    const fixture = createPowerSyncSqliteFixture();
    const t0 = Date.parse('2026-09-21T08:00:00.000Z');
    const interval = 10 * 60_000;
    let composed: ReturnType<typeof composeRoutine> | null = null;
    try {
      const trigger = createElapsedTrigger({ durationMs: interval, anchor: 'last-satisfied' });
      const created = await createRealRoutineComposition({
        fixture,
        routineTrigger: trigger,
        clock: { now: t0 + 35 * 60_000 },
        activatedAt: t0,
      });
      composed = created.composed;
      await composed.refreshLocalRoutineRegistrations();
      await composed.durableLocalRuntime.start();

      const rows = await readRoutineOutbox(fixture);
      expect(rows).toHaveLength(1);
      const revision = computeRoutineScheduleRevision({ trigger, activatedAt: t0 });
      const businessKey = `routine:${created.routineId}:elapsed:revision-${encodeURIComponent(revision)}:activation-${t0}:1`;
      expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({
        occurrenceKey: `${businessKey}:retry:${t0 + 30 * 60_000}`,
        workflowKey: 'routine.intervention',
      });
      expect(
        await fixture.db.get<{ became_due_at: string; scheduled_for: string }>(
          'SELECT became_due_at, scheduled_for FROM routine_occurrences WHERE occurrence_key = ?',
          [businessKey],
        ),
      ).toEqual({
        became_due_at: new Date(t0 + interval).toISOString(),
        scheduled_for: new Date(t0 + 30 * 60_000).toISOString(),
      });
    } finally {
      composed?.durableLocalRuntime.stop();
      fixture.close();
    }
  });
});
