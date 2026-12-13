import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PowerSyncDatabase } from '@powersync/node';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalPolicy, GoalVersionConflictError } from '../../../../domain';
import { PermanentlyDeleteGoalUseCase } from '../../../../application/use-cases/commands/permanently-delete-goal.use-case';
import { PowerSyncGoalDeletionTransactionRunner } from '../powersync-goal-deletion-transaction-runner';
import { GoalPowerSyncRepository } from '../goal-powersync.repository';

import { createTimeContext } from '@memoflow/time';
import type { DesktopLocalNotificationPort } from '@memoflow/notification-contracts';
import { createGoalLocalReminderPowerSync } from '../../../goal-local-reminder.powersync';

/**
 * Regression for #707.
 *
 * `goals` is a PowerSync-generated view over `ps_data__goals`; writes are applied
 * by INSTEAD OF triggers, so SQLite reports 0 affected rows for a successful
 * write. These cases must therefore run against the real PowerSync SQLite
 * runtime — a plain table fixture cannot observe the defect.
 */
let db: PowerSyncDatabase;
let dbPath: string;
let identityId: string;
let goalId: string;

beforeEach(async () => {
  identityId = `IdentityId_${randomUUID()}`;
  goalId = `IGoalId_${randomUUID()}`;
  dbPath = path.join(os.tmpdir(), `memoflow-goal-cas-${randomUUID()}.db`);
  db = new PowerSyncDatabase({ schema: PowerSyncAppSchema, database: { dbFilename: dbPath } });
  await db.waitForReady();
  await db.execute(
    `INSERT INTO goals (id, identity_id, name, status, sort_order, version, created_at, updated_at)
     VALUES (?, ?, ?, 'InProgress', 0, 1, ?, ?)`,
    [goalId, identityId, 'Goal CAS', '2026-10-29T00:00:00.000Z', '2026-10-29T00:00:00.000Z'],
  );
});

afterEach(async () => {
  await db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
});

async function loadGoal(): Promise<
  NonNullable<Awaited<ReturnType<GoalPowerSyncRepository['findByIdForIdentity']>>>
> {
  const repository = new GoalPowerSyncRepository(db);
  const goal = await repository.findByIdForIdentity(identityId, goalId, {
    includeChildren: false,
  });
  if (!goal) throw new Error('seeded goal was not readable');
  return goal;
}

describe('GoalPowerSyncRepository optimistic locking (real PowerSync view)', () => {
  it('uses the shared durable reminder ledger for recovery, completion and clock rollback', async () => {
    const cutoverAt = Date.parse('2030-02-01T00:00:00Z');
    const due = cutoverAt + 7_200_000;
    const notification = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    notification.mockImplementation(async (input, options) => {
      const tx = options?.txClient as Pick<typeof db, 'execute'>;
      await tx.execute(
        'INSERT INTO routine_local_notification_requested_outbox (id, identity_id, idempotency_key, status) VALUES (?, ?, ?, ?)',
        [input.operationId, input.envelope.identityId, input.envelope.idempotencyKey, 'pending'],
      );
      return {} as never;
    });
    const revoke = vi.fn<DesktopLocalNotificationPort['revoke']>().mockResolvedValue('goal-fact');
    const onWithdrawn = vi.fn();
    let active = false;
    const open = () =>
      createGoalLocalReminderPowerSync(db, {
        identityId,
        isActive: () => active,
        userTimeContextPort: {
          getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
        },
        notifications: { enqueueNotificationRequested: notification, revoke },
        onWithdrawn,
      });
    const triggers = [cutoverAt - 1, cutoverAt + 3_600_000, due].map((value) => ({
      value,
      type: 'AbsoluteAt',
      enabled: true,
    }));
    await db.execute('UPDATE goals SET reminder_config = ? WHERE id = ?', [
      JSON.stringify({ enabled: true, triggers }),
      goalId,
    ]);
    expect(await open().sweep(cutoverAt)).toBeNull();
    expect(await db.getAll('SELECT id FROM goal_local_reminder_cutovers')).toEqual([]);
    active = true;
    expect(await open().sweep(cutoverAt)).toBeNull();
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, goal_reminder_cutover_at, goal_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [identityId, new Date(cutoverAt).toISOString()],
    );
    expect(await open().sweep(cutoverAt)).toBe(cutoverAt + 3_600_000);
    expect(notification).not.toHaveBeenCalled();
    await open().sweep(due + 1); // restart after sleep misses two; consume only the newest
    await open().sweep(cutoverAt); // wall clock rollback
    await open().sweep(due + 2);
    expect(notification).toHaveBeenCalledOnce();
    const input = notification.mock.calls[0]![0];
    const key = input.envelope.idempotencyKey;
    expect(input.envelope.relatedEntity).toEqual({ type: 'Goal', id: goalId });
    expect(input.envelope.suggestedChannels).toEqual(['InApp', 'Desktop']);
    expect(
      await db.getAll('SELECT state, due_at FROM goal_local_reminder_plans ORDER BY due_at'),
    ).toEqual([
      { state: 'superseded', due_at: cutoverAt + 3_600_000 },
      { state: 'consumed', due_at: due },
    ]);
    expect(await open().allowsNotification(identityId, key)).toBe(true);
    expect(await open().allowsNotification('another-identity', key)).toBe(false);
    await db.execute("UPDATE goals SET status = 'Completed', completed_at = ? WHERE id = ?", [
      new Date(due + 2).toISOString(),
      goalId,
    ]);
    expect(await open().allowsNotification(identityId, key)).toBe(false);
    await open().sweep(due + 3);
    expect(revoke).toHaveBeenCalledOnce();
    expect(onWithdrawn).toHaveBeenCalledWith('goal-fact');
    await db.execute("UPDATE goals SET status = 'InProgress', completed_at = NULL WHERE id = ?", [
      goalId,
    ]);
    await open().sweep(due + 4);
    expect(notification).toHaveBeenCalledOnce();
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toEqual([]);
    expect(
      await db.getAll(
        'SELECT id, due_at, trigger_type, trigger_value FROM goal_reminder_consumptions',
      ),
    ).toEqual([
      {
        id: input.envelope.occurrenceKey,
        due_at: due,
        trigger_type: 'AbsoluteAt',
        trigger_value: due,
      },
    ]);
    // A fresh local ledger with the same synced terminal must not enqueue again.
    await db.execute('DELETE FROM goal_local_reminder_plans');
    await db.execute('DELETE FROM goal_local_reminder_cutovers');
    await open().sweep(due + 5);
    expect(notification).toHaveBeenCalledOnce();
  });

  it('updates a goal when the expected version still matches', async () => {
    const repository = new GoalPowerSyncRepository(db);
    const goal = await loadGoal();

    goal.updateBasicInfo({ name: 'Goal CAS renamed', summary: null, description: null });
    goal.advanceVersion();

    await expect(repository.saveRootWithExpectedVersion(goal, 1)).resolves.toBeUndefined();
    await expect(
      db.get<{ name: string; version: number }>('SELECT name, version FROM goals WHERE id = ?', [
        goalId,
      ]),
    ).resolves.toEqual({ name: 'Goal CAS renamed', version: 2 });
  });

  it('increments the stored version on every accepted update', async () => {
    const repository = new GoalPowerSyncRepository(db);

    for (const expectedVersion of [1, 2]) {
      const goal = await loadGoal();
      goal.updateBasicInfo({
        name: `Goal CAS v${expectedVersion + 1}`,
        summary: null,
        description: null,
      });
      goal.advanceVersion();
      await expect(
        repository.saveRootWithExpectedVersion(goal, expectedVersion),
      ).resolves.toBeUndefined();
    }

    await expect(
      db.get<{ version: number }>('SELECT version FROM goals WHERE id = ?', [goalId]),
    ).resolves.toEqual({ version: 3 });
  });

  it('deletes a goal when the expected version still matches', async () => {
    const repository = new GoalPowerSyncRepository(db);

    await expect(
      repository.deleteWithExpectedVersion(identityId, goalId, 1),
    ).resolves.toBeUndefined();
    await expect(db.getAll('SELECT id FROM goals WHERE id = ?', [goalId])).resolves.toEqual([]);
  });

  it.each(['commit', 'rollback'] as const)(
    'keeps permanent Goal deletion and relation cleanup in one real SDK transaction: %s',
    async (outcome) => {
      const now = '2026-10-30T00:00:00.000Z';
      const keyResultId = `IKeyResultId_${randomUUID()}`;
      const labelId = randomUUID();
      await db.writeTransaction(async (tx) => {
        await tx.execute('UPDATE goals SET archived_at = ? WHERE id = ?', [now, goalId]);
        await tx.execute(
          'INSERT INTO key_results (id, identity_id, goal_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [keyResultId, identityId, goalId, 'Release', now, now],
        );
        await tx.execute(
          'INSERT INTO goal_records (id, identity_id, goal_id, key_result_id, value) VALUES (?, ?, ?, ?, 1)',
          [randomUUID(), identityId, goalId, keyResultId],
        );
        await tx.execute(
          `INSERT INTO goal_reviews (id, identity_id, goal_id, reflection, system_context, reviewed_at, created_at, updated_at)
           VALUES (?, ?, ?, 'On track', ?, ?, ?, ?)`,
          [
            `IGoalReviewId_${randomUUID()}`,
            identityId,
            goalId,
            JSON.stringify({
              signals: [],
              windowStartAt: Date.parse(now) - 1000,
              windowEndAt: Date.parse(now),
              overallProgress: { startPercentage: 0, endPercentage: 1, deltaPercentage: 1 },
              keyResults: [],
              summary: { recordCount: 1, manualRecordCount: 1, taskContributionCount: 0 },
            }),
            now,
            now,
            now,
          ],
        );
        await tx.execute(
          `INSERT INTO key_result_weight_snapshots
             (id, identity_id, goal_id, key_result_id, old_weight, new_weight, weight_delta, snapshot_time, trigger, operator_id, created_at)
           VALUES (?, ?, ?, ?, 0, 1, 1, ?, 'Manual', ?, ?)`,
          [randomUUID(), identityId, goalId, keyResultId, now, identityId, now],
        );
        await tx.execute(
          'INSERT INTO labels (id, identity_id, name, normalized_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [labelId, identityId, 'Work', 'work', now, now],
        );
        await tx.execute(
          'INSERT INTO goal_labels (id, identity_id, goal_id, label_id) VALUES (?, ?, ?, ?)',
          [`${identityId}:${goalId}:${labelId}`, identityId, goalId, labelId],
        );
        await tx.execute(
          "INSERT INTO relations (id, identity_id, subject_type, subject_id, object_type, object_id) VALUES (?, ?, 'goal', ?, 'knowledge', ?)",
          [randomUUID(), identityId, goalId, randomUUID()],
        );
      });
      // Acknowledge the synthetic fixture, leaving only the command under test.
      await (await db.getCrudBatch())!.complete();
      expect(await db.getNextCrudTransaction()).toBeNull();

      const runner = new PowerSyncGoalDeletionTransactionRunner(db, (tx) => ({
        async unlinkAllForGoal(owner, id) {
          await tx.execute('DELETE FROM relations WHERE identity_id = ? AND subject_id = ?', [
            owner,
            id,
          ]);
          if (outcome === 'rollback') throw new Error('Relation cleanup failed');
          return 1;
        },
      }));
      const onDeleted = vi.fn(async () => {});
      const command = new PermanentlyDeleteGoalUseCase(new GoalPolicy(), runner, onDeleted);
      const tables = [
        'goal_labels',
        'goal_records',
        'goal_reviews',
        'goals',
        'key_result_weight_snapshots',
        'key_results',
        'relations',
      ];
      if (outcome === 'rollback') {
        await expect(command.execute(goalId, identityId, 1)).rejects.toThrow(
          'Relation cleanup failed',
        );
        expect(onDeleted).not.toHaveBeenCalled();
        expect(await db.getNextCrudTransaction()).toBeNull();
      } else {
        await expect(command.execute(goalId, identityId, 1)).resolves.toMatchObject({
          ok: true,
          data: { id: goalId },
        });
        expect(onDeleted).toHaveBeenCalledExactlyOnceWith({ identityId });
        const batch = await db.getNextCrudTransaction();
        expect(batch?.crud.map((op) => op.table).sort()).toEqual(tables);
        expect(batch?.crud.every((op) => op.op === 'DELETE')).toBe(true);
        expect(batch?.crud.find((op) => op.table === 'goals')?.previousValues).toEqual({
          identity_id: identityId,
          version: 1,
        });
        expect(batch?.crud.find((op) => op.table === 'goal_labels')?.previousValues).toEqual({
          goal_id: goalId,
          label_id: labelId,
        });
        await batch!.complete();
        expect(await db.getNextCrudTransaction()).toBeNull();
      }
      for (const table of tables) {
        expect(await db.getAll(`SELECT id FROM ${table}`)).toHaveLength(
          outcome === 'commit' ? 0 : 1,
        );
      }
      expect(await db.getAll('SELECT id FROM labels')).toEqual([{ id: labelId }]);
    },
  );

  it('still rejects an update when another client already changed the version', async () => {
    const repository = new GoalPowerSyncRepository(db);
    const goal = await loadGoal();
    await db.execute('UPDATE goals SET version = 2 WHERE id = ?', [goalId]);

    goal.updateBasicInfo({ name: 'stale write', summary: null, description: null });
    goal.advanceVersion();

    await expect(repository.saveRootWithExpectedVersion(goal, 1)).rejects.toBeInstanceOf(
      GoalVersionConflictError,
    );
    await expect(
      db.get<{ name: string; version: number }>('SELECT name, version FROM goals WHERE id = ?', [
        goalId,
      ]),
    ).resolves.toEqual({ name: 'Goal CAS', version: 2 });
  });

  it('still rejects a delete when another client already changed the version', async () => {
    const repository = new GoalPowerSyncRepository(db);
    await db.execute('UPDATE goals SET version = 2 WHERE id = ?', [goalId]);

    await expect(
      repository.deleteWithExpectedVersion(identityId, goalId, 1),
    ).rejects.toBeInstanceOf(GoalVersionConflictError);
    await expect(db.getAll('SELECT id FROM goals WHERE id = ?', [goalId])).resolves.toEqual([
      { id: goalId },
    ]);
  });

  it('does not treat a foreign identity as a matching goal', async () => {
    const repository = new GoalPowerSyncRepository(db);

    await expect(
      repository.deleteWithExpectedVersion(`IdentityId_${randomUUID()}`, goalId, 1),
    ).rejects.toBeInstanceOf(GoalVersionConflictError);
    await expect(db.getAll('SELECT id FROM goals WHERE id = ?', [goalId])).resolves.toEqual([
      { id: goalId },
    ]);
  });
});
