import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PowerSyncDatabase } from '@powersync/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PowerSyncTaskOccurrenceRepository } from '../task-occurrence-powersync.repository';
import { PowerSyncTaskGoalOutboxDispatchStore } from '../powersync-task-goal-outbox-dispatch-store';
import { PowerSyncTaskWriteTransactionRunner } from '../powersync-task-write-transaction-runner';
import { OptimisticConcurrencyError } from '../../../../domain/errors/optimistic-concurrency.error';

import { TaskGoalBindingSchema } from '@memoflow/task-contracts';
import { createTimeContext } from '@memoflow/time';
import type { DesktopLocalNotificationPort } from '@memoflow/notification-contracts';
import { DeleteTaskOccurrenceUseCase } from '../../../../application/use-cases/commands/delete-task-occurrence.use-case';
import { UpdateTaskPlanUseCase } from '../../../../application/use-cases/commands/update-task-plan.use-case';
import { absoluteTaskReminderIdentity } from '../../../schedule-projection-source';
import { PauseTaskPlanUseCase } from '../../../../application/use-cases/commands/pause-task-plan.use-case';
import { ActivateTaskPlanUseCase } from '../../../../application/use-cases/commands/activate-task-plan.use-case';
import { reevaluateTaskPlanOutcome } from '../../../../application/use-cases/commands/task-plan-outcome-reevaluation';
import { TaskOccurrenceGenerationService } from '../../../../domain/services/task-occurrence-generation-service';
import { BindTaskToGoalUseCase } from '../../../../application/use-cases/commands/bind-task-to-goal.use-case';
import { UnbindTaskFromGoalUseCase } from '../../../../application/use-cases/commands/unbind-task-from-goal.use-case';
import { PowerSyncTaskPlanRepository } from '../task-plan-powersync.repository';
import { createTaskLocalReminderPowerSync } from '../../../task-local-reminder.powersync';
import {
  aLoadedTaskPlan,
  anAbsoluteReminder,
  canonicalTaskPlanScheduleForTest,
  aTimePointTiming,
  aRecurringTask,
  aDailyRecurrence,
  TASK_TEST_TIME_CONTEXT,
  TASK_TEST_USER_TIME_CONTEXT_PORT,
  aRelativeReminder,
  aTaskOccurrence,
  anIdentityId,
} from '../../../../../testing';

// #709: real PowerSync views/INSTEAD OF triggers are required to reproduce zero changes().
let db: PowerSyncDatabase;
let dbPath: string;
const identityId = 'IdentityId_task-regression';
const occurrenceId = 'TaskOccurrenceId_regression';
const testBinding = TaskGoalBindingSchema.parse({
  goalId: 'GoalId_11111111-1111-4111-8111-111111111111',
});
const now = '2026-10-29T00:00:00.000Z';
const future = '2026-10-29T00:01:00.000Z';

beforeEach(async () => {
  const { PowerSyncAppSchema } = await import('@memoflow/powersync-schema');
  dbPath = path.join(os.tmpdir(), `memoflow-task-${randomUUID()}.db`);
  db = new PowerSyncDatabase({
    schema: PowerSyncAppSchema,
    database: { dbFilename: dbPath },
  });
  await db.waitForReady();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
});

async function seedOccurrence(id = occurrenceId) {
  await db.execute(
    `INSERT INTO task_occurrences
     (id, plan_id, identity_id, occurrence_key, schedule_date, schedule_timing,
      importance_snapshot, status, checklist_state, version, created_at, updated_at)
     VALUES (?, 'TaskPlanId_regression', ?, 'regression:2026-10-29', '2026-10-29',
      '{"kind":"AllDay"}', 'Moderate', 'Pending', '[]', 1, ?, ?)`,
    [id, identityId, now, now],
  );
}
async function loadOccurrence() {
  const occurrence = await new PowerSyncTaskOccurrenceRepository(db).findByIdForIdentity(
    identityId,
    occurrenceId,
  );
  if (!occurrence) throw new Error('seeded occurrence was not readable');
  return occurrence;
}
async function seedOutbox(status = 'PENDING', availableAt = now) {
  await db.execute(
    `INSERT INTO task_goal_outbox
     (id, identity_id, payload, status, attempts, available_at, last_error, dispatched_at,
      created_at, updated_at)
     VALUES ('event', ?, '{}', ?, 3, ?, 'failed', ?, ?, ?)`,
    [identityId, status, availableAt, now, now, now],
  );
}
const store = () => new PowerSyncTaskGoalOutboxDispatchStore(db, { now: () => new Date(now) });
const outbox = () => db.get<Record<string, unknown>>('SELECT * FROM task_goal_outbox');

describe('task mutations on real PowerSync views', () => {
  it('moves today’s OneTime execution and replaces only its pending relative reminder, then settles the original id', async () => {
    const start = Date.parse(now);
    const owner = anIdentityId();
    const schedule = (day: number) =>
      canonicalTaskPlanScheduleForTest(
        'OneTime',
        start + day * 86400000,
        aTimePointTiming(18 * 60),
        null,
      );
    const plan = aLoadedTaskPlan({
      identityId: owner,
      schedule: schedule(0),
      reminderConfig: aRelativeReminder(30),
    });
    const plans = new PowerSyncTaskPlanRepository(db);
    const repo = new PowerSyncTaskOccurrenceRepository(db);
    const runner = new PowerSyncTaskWriteTransactionRunner(db);
    const generator = new TaskOccurrenceGenerationService();
    await plans.save(plan);
    const [slot] = generator.generateOccurrences(plan, TASK_TEST_TIME_CONTEXT);
    await repo.saveMany([slot!]);
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const driver = createTaskLocalReminderPowerSync(db, {
      identityId: owner,
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      notifications: { enqueueNotificationRequested: enqueue, revoke: vi.fn() },
      isActive: () => true,
    });
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, task_reminder_cutover_at, task_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [owner, now],
    );
    const oldDue = start + 17.5 * 3600000;
    expect(await driver.sweep(start)).toBe(oldDue);
    const edit = new UpdateTaskPlanUseCase(
      plans,
      repo,
      runner,
      TASK_TEST_USER_TIME_CONTEXT_PORT,
      () => start + 3600000,
    );
    expect((await edit.execute(plan.id, owner, { schedule: schedule(1).toDTO() })).ok).toBe(true);
    const fresh = (await plans.findByIdForIdentity(owner, plan.id))!;
    const facts = await repo.findByPlanId(plan.id, owner, 'facts');
    expect(facts).toMatchObject([
      {
        id: slot!.id,
        occurrenceKey: slot!.occurrenceKey,
        version: 1,
        scheduleDate: '2026-10-30',
        status: 'Pending',
      },
    ]);
    expect(
      generator.generateOccurrences(fresh, TASK_TEST_TIME_CONTEXT, { existingOccurrences: facts }),
    ).toEqual([]);
    expect(generator.generateOccurrences(fresh, TASK_TEST_TIME_CONTEXT)[0]!.id).toBe(slot!.id);
    expect(await driver.sweep(oldDue)).toBe(oldDue + 86400000);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT state FROM task_local_reminder_plans ORDER BY state')).toEqual([
      { state: 'pending' },
      { state: 'revoked' },
    ]);
    await driver.sweep(oldDue + 86400000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await runner.run(async (repos) => {
      const current = (await repos.occurrenceRepository.findByIdForIdentity(owner, slot!.id))!;
      current.complete();
      await repos.occurrenceRepository.save(current);
      await reevaluateTaskPlanOutcome(repos, owner, plan.id, current.id, TASK_TEST_TIME_CONTEXT);
    });
    expect((await plans.findByIdForIdentity(owner, plan.id))!.outcome).toBe('Succeeded');
  });

  it('consumes a plan-level absolute reminder once across representative changes and restarts', async () => {
    const owner = anIdentityId();
    const start = Date.parse(now);
    const due = start + 9 * 3600000;
    const plan = aLoadedTaskPlan({
      identityId: owner,
      reminderConfig: anAbsoluteReminder(due),
      schedule: canonicalTaskPlanScheduleForTest('Recurring', start, aTimePointTiming(9 * 60), {
        ...aDailyRecurrence(),
        end: { kind: 'Count', count: 3 },
      }),
    });
    await new PowerSyncTaskPlanRepository(db).save(plan);
    const repo = new PowerSyncTaskOccurrenceRepository(db);
    const slots = new TaskOccurrenceGenerationService().generateOccurrences(
      plan,
      TASK_TEST_TIME_CONTEXT,
      { now: start },
    );
    await repo.saveMany(slots);
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, task_reminder_cutover_at, task_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [owner, now],
    );
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const driver = () =>
      createTaskLocalReminderPowerSync(db, {
        identityId: owner,
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        notifications: { enqueueNotificationRequested: enqueue, revoke: vi.fn() },
        isActive: () => true,
      });
    expect(await driver().sweep(start)).toBe(due);
    slots[0]!.complete();
    await repo.save(slots[0]!);
    await driver().sweep(due);
    expect(enqueue.mock.calls[0]![0].envelope.relatedEntity?.id).toBe(slots[1]!.id);
    slots[1]!.complete();
    await repo.save(slots[1]!);
    await driver().sweep(due + 1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const { consumptionId } = absoluteTaskReminderIdentity(owner, plan.id, due);
    expect(
      await db.getAll('SELECT id,occurrence_id,occurrence_key FROM task_reminder_consumptions'),
    ).toEqual([{ id: consumptionId, occurrence_id: null, occurrence_key: null }]);
  });

  it('commits deletion and causal retractions together; no physical delete, refill or duplicate after retry', async () => {
    const plans = new PowerSyncTaskPlanRepository(db);
    const repo = new PowerSyncTaskOccurrenceRepository(db);
    const plan = aLoadedTaskPlan();
    await plans.save(plan);
    const pending = await aTaskOccurrence({ planId: plan.id, identityId: plan.identityId });
    await repo.save(pending);
    const occ = (await repo.findByIdForIdentity(plan.identityId, pending.id))!;
    occ.complete(3, 'evidence');
    await repo.save(occ);
    await db.execute(
      "UPDATE task_plans SET outcome='Succeeded',status='Closed',closed_at=? WHERE id=?",
      [now, plan.id],
    );
    const retract = vi.fn(async (_tx: unknown, _id: string, _source: unknown) => {});
    const runner = new PowerSyncTaskWriteTransactionRunner(db, undefined, retract);
    const command = new DeleteTaskOccurrenceUseCase(runner, TASK_TEST_USER_TIME_CONTEXT_PORT);
    retract.mockRejectedValueOnce(new Error('Goal write failed'));
    expect((await command.execute(occ.id, plan.identityId)).ok).toBe(false);
    expect((await repo.findByIdForIdentity(plan.identityId, occ.id))?.status).toBe('Completed');
    expect((await plans.findByIdForIdentity(plan.identityId, plan.id))?.outcome).toBe('Succeeded');
    retract.mockClear();
    expect((await command.execute(occ.id, plan.identityId)).ok).toBe(true);
    expect((await command.execute(occ.id, plan.identityId)).ok).toBe(true);
    expect(retract.mock.calls.map((call) => call[2])).toEqual([
      { type: 'TaskOccurrence', id: occ.id, sourceVersion: 3 },
      { type: 'TaskPlan', id: plan.id, sourceVersion: 3 },
    ]);
    expect((await plans.findByIdForIdentity(plan.identityId, plan.id))?.outcome).toBe('Open');
    await repo.saveMany([pending]);
    expect(await repo.findByIdForIdentity(plan.identityId, occ.id)).toBeNull();
    expect(await repo.findByPlanId(plan.id, plan.identityId, 'facts')).toMatchObject([
      { version: 3, deletedAt: expect.any(Number), result: { note: 'evidence' } },
    ]);
  });

  it.each([3, 4])(
    'settles a finite pause on resume day %i without fabricating a completion',
    async (day) => {
      const plans = new PowerSyncTaskPlanRepository(db);
      const repo = new PowerSyncTaskOccurrenceRepository(db);
      const runner = new PowerSyncTaskWriteTransactionRunner(db);
      const time = TASK_TEST_USER_TIME_CONTEXT_PORT;
      const start = Date.parse('2026-10-01T09:00:00Z');
      const date = (n: number) => start + (n - 1) * 86400000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      const plan = aRecurringTask({
        startDate: start,
        recurrence: { ...aDailyRecurrence(), end: { kind: 'Count', count: 3 } },
      });
      await plans.save(plan);
      const service = new TaskOccurrenceGenerationService();
      const slots = service.generateOccurrences(plan, TASK_TEST_TIME_CONTEXT, { now: start });
      expect(slots).toHaveLength(3);
      await repo.saveMany(slots);
      const complete = async (index: number) =>
        runner.run(async (repos) => {
          const occ = (await repos.occurrenceRepository.findByIdForIdentity(
            plan.identityId,
            slots[index]!.id,
          ))!;
          occ.complete(12, 'recorded', undefined, {
            taskTitle: plan.title,
            goalBinding: TaskGoalBindingSchema.parse({
              goalId: testBinding.goalId,
              keyResultId: 'KeyResultId_11111111-1111-4111-8111-111111111111',
              progressRule: { mode: 'Fixed', trigger: 'PlanCompletion', value: 3 },
            }),
          });
          await repos.occurrenceRepository.save(occ);
          await reevaluateTaskPlanOutcome(
            repos,
            plan.identityId,
            plan.id,
            occ.id,
            TASK_TEST_TIME_CONTEXT,
          );
        });
      await complete(0);
      clock.mockReturnValue(date(2));
      expect(
        (
          await new PauseTaskPlanUseCase(plans, repo, runner, time).execute(
            plan.id,
            plan.identityId,
          )
        ).ok,
      ).toBe(true);
      clock.mockReturnValue(date(day));
      const resumed = await new ActivateTaskPlanUseCase(plans, repo, runner, time).execute(
        plan.id,
        plan.identityId,
      );
      expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
      const pauses = await plans.findPauseWindows(plan.identityId, plan.id);
      expect(pauses).toMatchObject([{ from: '2026-10-02', resume: '2026-10-0' + day }]);
      const facts = await repo.findByPlanId(plan.id, plan.identityId, 'facts');
      expect(facts).toHaveLength(day === 3 ? 2 : 1);
      expect(
        service.generateOccurrences(plan, TASK_TEST_TIME_CONTEXT, {
          now: start,
          existingOccurrences: facts,
          pauses,
        }),
      ).toHaveLength(0);
      if (day === 3) await complete(2);
      expect((await plans.findByIdForIdentity(plan.identityId, plan.id))?.outcome).toBe(
        'Succeeded',
      );
      const records = await db.getAll<{ payload: string }>('SELECT payload FROM task_goal_outbox');
      expect(records.map((r) => JSON.parse(r.payload))).toMatchObject([
        { action: 'apply', source: { type: 'TaskPlan', id: plan.id }, value: 3 },
      ]);
    },
  );

  it.each(['pause', 'reschedule'] as const)(
    'tracks %s as a revision-bound retirement and reuses the slot on regeneration',
    async (action) => {
      await seedOccurrence();
      const before = await loadOccurrence();
      await (await db.getNextCrudTransaction())!.complete();
      const repo = new PowerSyncTaskOccurrenceRepository(db);
      if (action === 'pause')
        expect(
          await repo.deleteIncompleteOccurrencesFrom(
            String(before.planId),
            identityId,
            before.scheduleDate,
          ),
        ).toBe(1);
      else await repo.deleteMany(identityId, [occurrenceId]);
      expect(await repo.findByIdForIdentity(identityId, occurrenceId)).toBeNull();
      const retirement = (await db.getNextCrudTransaction())!;
      expect(retirement.crud.map((entry) => entry.toJSON())).toMatchObject([
        {
          op: 'PATCH',
          type: 'task_occurrences',
          id: occurrenceId,
          old: { version: 1, identity_id: identityId, status: 'Pending' },
          data: { status: 'Retired', deleted_at: expect.any(String) },
        },
      ]);
      await retirement.complete();
      await repo.saveMany([before]);
      expect(
        (await db.getNextCrudTransaction())!.crud.map((entry) => entry.toJSON()),
      ).toMatchObject([
        {
          op: 'PATCH',
          old: { version: 1, status: 'Retired' },
          data: { status: 'Pending', deleted_at: null },
        },
      ]);
      expect(await db.getAll('SELECT id,status,version,deleted_at FROM task_occurrences')).toEqual([
        { id: occurrenceId, status: 'Pending', version: 1, deleted_at: null },
      ]);
      before.complete(12, 'done');
      await repo.save(before);
      await repo.deleteMany(identityId, [occurrenceId]);
      expect((await loadOccurrence()).status).toBe('Completed');
    },
  );

  it.each(['bind', 'unbind'] as const)(
    'does not reopen a plan completed while awaiting %s context',
    async (action) => {
      const plan = aLoadedTaskPlan();
      if (action === 'unbind') plan.bindToGoal(testBinding.goalId);
      const plans = new PowerSyncTaskPlanRepository(db);
      await plans.save(plan);
      const time = {
        getUserTimeContext: async () => {
          // Projection-only writes deliberately preserve the definition version.
          await db.execute(
            "UPDATE task_plans SET status='Closed', outcome='Succeeded', closed_at=? WHERE id=?",
            [now, plan.id],
          );
          return createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
        },
      };
      const runner = new PowerSyncTaskWriteTransactionRunner(db);
      const result =
        action === 'bind'
          ? await new BindTaskToGoalUseCase(runner, time).execute(
              plan.id,
              plan.identityId,
              testBinding,
            )
          : await new UnbindTaskFromGoalUseCase(runner, time).execute(plan.id, plan.identityId);
      expect(result.ok).toBe(false);
      expect(
        await db.get('SELECT status, outcome, closed_at, goal_id, version FROM task_plans'),
      ).toEqual({
        status: 'Closed',
        outcome: 'Succeeded',
        closed_at: now,
        goal_id: action === 'bind' ? null : testBinding.goalId,
        version: 1,
      });
    },
  );

  it.each(['version', 'owner', 'outcome', 'missing'])(
    'fails a stale definition save on %s, despite PowerSync reporting zero changes',
    async (change) => {
      const plan = aLoadedTaskPlan();
      const plans = new PowerSyncTaskPlanRepository(db);
      await plans.save(plan);
      plan.bindToGoal(testBinding.goalId);
      plan.advanceVersion();
      const sql = {
        version: "UPDATE task_plans SET name='Peer', version=2",
        owner: "UPDATE task_plans SET identity_id='other'",
        outcome: "UPDATE task_plans SET status='Closed', outcome='Succeeded'",
        missing: 'DELETE FROM task_plans',
      }[change];
      await db.execute(sql);
      const before = await db.getAll('SELECT * FROM task_plans');
      await expect(plans.save(plan)).rejects.toThrow(OptimisticConcurrencyError);
      expect(await db.getAll('SELECT * FROM task_plans')).toEqual(before);
    },
  );

  it('binds and unbinds once per transaction with an unchanged lifecycle', async () => {
    const plan = aLoadedTaskPlan();
    await new PowerSyncTaskPlanRepository(db).save(plan);
    const time = {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    };
    const runner = new PowerSyncTaskWriteTransactionRunner(db);
    expect(
      (await new BindTaskToGoalUseCase(runner, time).execute(plan.id, plan.identityId, testBinding))
        .ok,
    ).toBe(true);
    expect(await db.get('SELECT goal_id,version,status FROM task_plans')).toEqual({
      goal_id: testBinding.goalId,
      version: 2,
      status: 'Active',
    });
    expect(
      (await new UnbindTaskFromGoalUseCase(runner, time).execute(plan.id, plan.identityId)).ok,
    ).toBe(true);
    expect(await db.get('SELECT goal_id,version,status FROM task_plans')).toEqual({
      goal_id: null,
      version: 3,
      status: 'Active',
    });
  });
  it('recovers one latest reminder, atomically rolls back, and revokes on completion without replay', async () => {
    const owner = anIdentityId();
    const date = Date.parse(now);
    const timeContext = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
    const plan = aLoadedTaskPlan({
      identityId: owner,
      reminderConfig: aRelativeReminder(30).addRelativeTrigger(15, 'Minutes'),
    });
    await new PowerSyncTaskPlanRepository(db).save(plan);
    const occurrenceRepository = new PowerSyncTaskOccurrenceRepository(db);
    const occurrence = await aTaskOccurrence({
      planId: plan.id,
      identityId: owner,
      occurrenceDate: date,
      timeContext,
    });
    await occurrenceRepository.save(occurrence);
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const revoke = vi
      .fn<DesktopLocalNotificationPort['revoke']>()
      .mockResolvedValue('test-notification');
    const onWithdrawn = vi.fn();
    const options = {
      identityId: String(owner),
      userTimeContextPort: { getUserTimeContext: async () => timeContext },
      notifications: { enqueueNotificationRequested: enqueue, revoke },
      isActive: () => true,
      onWithdrawn,
    };
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, task_reminder_cutover_at, task_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [owner, new Date(date + 8 * 3_600_000).toISOString()],
    );
    const driver = () => createTaskLocalReminderPowerSync(db, options);
    expect(await driver().sweep(date + 8 * 3_600_000)).toBe(date + (8 * 60 + 30) * 60_000);
    expect(enqueue).not.toHaveBeenCalled();
    const afterBoth = date + 9 * 3_600_000;
    let forceError = true;
    enqueue.mockImplementation(async (input, txOptions) => {
      const tx = txOptions?.txClient as Pick<typeof db, 'execute'>;
      await tx.execute(
        'INSERT INTO routine_local_notification_requested_outbox (id, identity_id, idempotency_key, status) VALUES (?, ?, ?, ?)',
        [input.operationId, input.envelope.identityId, input.envelope.idempotencyKey, 'pending'],
      );
      if (forceError) throw new Error('failure after notification enqueue');
      return {} as never;
    });
    await expect(driver().sweep(afterBoth)).rejects.toThrow('failure after notification enqueue');
    expect(await db.getAll('SELECT state FROM task_local_reminder_plans')).toEqual([
      { state: 'pending' },
      { state: 'pending' },
    ]);
    expect(
      await db.getAll('SELECT id FROM routine_local_notification_requested_outbox'),
    ).toHaveLength(0);
    expect(await db.getAll('SELECT id FROM task_reminder_consumptions')).toHaveLength(0);
    forceError = false;
    await driver().sweep(afterBoth);
    expect(await db.getAll('SELECT id FROM task_reminder_consumptions')).toHaveLength(1);
    await driver().sweep(afterBoth + 1);
    const successful = enqueue.mock.calls[1]?.[0];
    expect(successful?.envelope.suggestedChannels).toEqual(['InApp', 'Desktop']);
    expect(enqueue).toHaveBeenCalledTimes(2); // one failed attempt, one durable success
    expect(await db.getAll('SELECT state FROM task_local_reminder_plans ORDER BY state')).toEqual([
      { state: 'consumed' },
      { state: 'superseded' },
    ]);
    const key = successful!.envelope.idempotencyKey;
    expect(await driver().allowsNotification(String(owner), key)).toBe(true);
    occurrence.complete(afterBoth + 2);
    await occurrenceRepository.save(occurrence);
    expect(await driver().allowsNotification(String(owner), key)).toBe(false);
    await driver().sweep(afterBoth + 3);
    expect(revoke).toHaveBeenCalledOnce();
    expect(onWithdrawn).toHaveBeenCalledWith('test-notification');
    occurrence.uncomplete(afterBoth + 4);
    await occurrenceRepository.save(occurrence);
    await driver().sweep(afterBoth + 5);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('waits for the synced Task cutoff and merges terminal consumption without a second enqueue', async () => {
    const owner = anIdentityId();
    const date = Date.parse(now);
    const boundary = date + 8 * 3_600_000;
    const timeContext = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
    const plan = aLoadedTaskPlan({ identityId: owner, reminderConfig: aRelativeReminder(30) });
    await new PowerSyncTaskPlanRepository(db).save(plan);
    await new PowerSyncTaskOccurrenceRepository(db).save(
      await aTaskOccurrence({
        planId: plan.id,
        identityId: owner,
        occurrenceDate: date,
        timeContext,
      }),
    );
    const enqueue = vi
      .fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>()
      .mockResolvedValue({} as never);
    const settings = {
      identityId: String(owner),
      userTimeContextPort: { getUserTimeContext: async () => timeContext },
      notifications: {
        enqueueNotificationRequested: enqueue,
        revoke: vi.fn().mockResolvedValue(null),
      },
      isActive: () => true,
    };
    const open = () => createTaskLocalReminderPowerSync(db, settings);
    expect(await open().sweep(boundary)).toBeNull();
    expect(await db.getAll('SELECT id FROM task_local_reminder_cutovers')).toEqual([]);
    await db.execute(
      `
      INSERT INTO notification_desktop_cutovers
      (id, protocol_version, watermark, mode, task_reminder_cutover_at, task_reminders_local)
      VALUES (?, 1, 0, 'desktop-local', ?, 1)
    `,
      [owner, new Date(boundary).toISOString()],
    );
    const due = await open().sweep(boundary);
    expect(due).toBe(boundary + 30 * 60_000);
    await open().sweep(due!);
    expect(enqueue).toHaveBeenCalledOnce();
    const first = enqueue.mock.calls[0][0];
    const receipt = await db.get<{ id: string; due_at: number }>(
      'SELECT id, due_at FROM task_reminder_consumptions',
    );
    expect(receipt.due_at).toBe(due);
    // Simulate a second device with downloaded consumption but without
    // the emitting device's runtime ledger. The signed-in Fact is one.
    await db.execute('DELETE FROM task_local_reminder_plans WHERE id = ?', [receipt.id]);
    await open().sweep(due! + 1);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(await db.get('SELECT state FROM task_local_reminder_plans')).toEqual({
      state: 'closed',
    });
    await db.execute(
      'UPDATE notification_desktop_cutovers SET task_reminders_local = 0 WHERE id = ?',
      [owner],
    );
    expect(await open().allowsNotification(String(owner), first.envelope.idempotencyKey)).toBe(
      false,
    );
    expect(await open().sweep(due! + 2)).toBeNull();
  });

  it('proves both target tables are views whose successful updates report zero rows', async () => {
    await seedOccurrence();
    await seedOutbox();
    for (const table of ['task_occurrences', 'task_goal_outbox']) {
      expect(await db.get('SELECT type FROM sqlite_master WHERE name = ?', [table])).toEqual({
        type: 'view',
      });
      const result = await db.execute(`UPDATE ${table} SET updated_at = ?`, [future]);
      expect(result.rowsAffected).toBe(0);
      expect(await db.get(`SELECT updated_at FROM ${table}`)).toEqual({
        updated_at: future,
      });
    }
  });

  for (const transactionBound of [false, true]) {
    it(`updates a matching occurrence (${transactionBound ? 'owner transaction' : 'standalone'})`, async () => {
      await seedOccurrence();
      const occurrence = await loadOccurrence();
      occurrence.start(Date.parse(now));
      const save = transactionBound
        ? new PowerSyncTaskWriteTransactionRunner(db).run(({ occurrenceRepository }) =>
            occurrenceRepository.save(occurrence),
          )
        : new PowerSyncTaskOccurrenceRepository(db).save(occurrence);
      await expect(save).resolves.toBeUndefined();
      expect(await db.get('SELECT status, version FROM task_occurrences')).toEqual({
        status: 'InProgress',
        version: 2,
      });
    });
  }

  for (const change of ['version', 'identity']) {
    it(`preserves the occurrence conflict error after ${change} changes`, async () => {
      await seedOccurrence();
      const occurrence = await loadOccurrence();
      occurrence.start(Date.parse(now));
      await db.execute(
        change === 'version'
          ? 'UPDATE task_occurrences SET version = 3'
          : "UPDATE task_occurrences SET identity_id = 'other'",
      );
      const error = new OptimisticConcurrencyError(
        'TaskOccurrence',
        occurrenceId,
        1,
        change === 'version' ? 3 : 1,
      );
      await expect(new PowerSyncTaskOccurrenceRepository(db).save(occurrence)).rejects.toThrow(
        error,
      );
      expect(await db.get('SELECT status, version, identity_id FROM task_occurrences')).toEqual({
        status: 'Pending',
        version: change === 'version' ? 3 : 1,
        identity_id: change === 'version' ? identityId : 'other',
      });
    });
  }

  it('skips fresh projection replay but preserves mutation CAS with the same id (#1127)', async () => {
    await seedOccurrence();
    const replay = await loadOccurrence();
    await db.execute("UPDATE task_occurrences SET status = 'InProgress', version = 3");
    const repository = new PowerSyncTaskOccurrenceRepository(db);
    await expect(repository.saveMany([replay])).resolves.toBeUndefined();
    expect(await db.get('SELECT status, version FROM task_occurrences')).toEqual({
      status: 'InProgress',
      version: 3,
    });
    replay.start();
    await expect(repository.saveMany([replay])).rejects.toThrow(OptimisticConcurrencyError);
  });

  it('preserves insert-on-missing and duplicate occurrence-key fallback', async () => {
    await seedOccurrence();
    const occurrence = await loadOccurrence();
    await db.execute('DELETE FROM task_occurrences');
    const repository = new PowerSyncTaskOccurrenceRepository(db);
    await expect(repository.save(occurrence)).resolves.toBeUndefined();
    expect(await db.getAll('SELECT id FROM task_occurrences')).toEqual([{ id: occurrenceId }]);
    await db.execute('DELETE FROM task_occurrences');
    await seedOccurrence('other-occurrence');
    await expect(repository.save(occurrence)).resolves.toBeUndefined();
    expect(await db.getAll('SELECT id FROM task_occurrences')).toEqual([
      { id: 'other-occurrence' },
    ]);
  });

  for (const status of ['PENDING', 'PROCESSING']) {
    it(`claims due ${status}, preserves payload and excludes the live lease`, async () => {
      await seedOutbox(status);
      await expect(store().claimPending(10)).resolves.toEqual([
        { eventId: 'event', payload: '{}' },
      ]);
      expect(await outbox()).toMatchObject({
        status: 'PROCESSING',
        available_at: future,
        attempts: 3,
      });
      await expect(store().claimPending(10)).resolves.toEqual([]);
    });
  }

  for (const change of [
    "status = 'DELIVERED'",
    "available_at = '2026-10-29T00:01:00.000Z'",
    'deleted',
  ]) {
    it(`rejects a stale claim candidate after ${change}`, async () => {
      await seedOutbox();
      const writeTransaction = db.writeTransaction.bind(db);
      vi.spyOn(db, 'writeTransaction').mockImplementation((callback) =>
        writeTransaction(async (tx) => {
          const getAll = tx.getAll.bind(tx);
          vi.spyOn(tx, 'getAll').mockImplementation(async (sql, parameters) => {
            const rows = await getAll(sql, parameters);
            if (sql.includes('ORDER BY') && sql.includes('available_at')) {
              await tx.execute(
                change === 'deleted'
                  ? 'DELETE FROM task_goal_outbox'
                  : `UPDATE task_goal_outbox SET ${change}`,
              );
            }
            return rows;
          });
          return callback(tx);
        }),
      );
      await expect(store().claimPending(10)).resolves.toEqual([]);
      const rows = await db.getAll<Record<string, unknown>>('SELECT * FROM task_goal_outbox');
      if (change === 'deleted') expect(rows).toEqual([]);
      else
        expect(rows[0]).toMatchObject({
          status: change.startsWith('status') ? 'DELIVERED' : 'PENDING',
          available_at: change.startsWith('available_at') ? future : now,
        });
    });
  }

  for (const status of ['DELIVERED', 'DEAD_LETTER']) {
    it(`does not claim ${status} events`, async () => {
      await seedOutbox(status);
      await expect(store().claimPending(10)).resolves.toEqual([]);
      expect(await outbox()).toMatchObject({ status, available_at: now });
    });
  }
  it('does not claim missing events or future pending events', async () => {
    await expect(store().claimPending(10)).resolves.toEqual([]);
    await seedOutbox('PENDING', future);
    await expect(store().claimPending(10)).resolves.toEqual([]);
    expect(await outbox()).toMatchObject({
      status: 'PENDING',
      available_at: future,
    });
  });

  it('replays a dead letter and reports success', async () => {
    await seedOutbox('DEAD_LETTER');
    await expect(store().replayDeadLetter('event')).resolves.toBe(true);
    expect(await outbox()).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      available_at: now,
      last_error: null,
      dispatched_at: null,
    });
    await expect(store().replayDeadLetter('event')).resolves.toBe(false);
  });
  for (const status of ['PENDING', 'PROCESSING', 'DELIVERED']) {
    it(`rejects replay of ${status} without modifying it`, async () => {
      await seedOutbox(status);
      await expect(store().replayDeadLetter('event')).resolves.toBe(false);
      expect(await outbox()).toMatchObject({
        status,
        attempts: 3,
        last_error: 'failed',
      });
    });
  }
  it('returns false when replaying a missing event', async () => {
    await expect(store().replayDeadLetter('missing')).resolves.toBe(false);
  });
});
