import { AddKeyResultSchema } from '@memoflow/goal-contracts';
import { retractTaskContributionPowerSync } from '@memoflow/goal/mobile';
import { CreateTaskPlanSchema } from '@memoflow/task-contracts';
import { createTaskModule, createTaskPowerSyncRepositories } from '@memoflow/task/mobile';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeGoal } from './compose-goal';
import { composeTaskGoal } from './compose-task-goal';
import { boundIdentity } from './offline-context';
import { createOfflineTaskClient } from './offline-task-client';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function setup() {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  let identity = owner;
  const getIdentityId = boundIdentity(owner, () => identity);
  const time = {
    async getUserTimeContext() {
      return createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
    },
  };
  const goal = await composeGoal(db, time, getIdentityId, vi.fn());
  const refresh = vi.fn(goal.refreshDetail);
  const worker = composeTaskGoal(db, getIdentityId, refresh);
  const repositories = createTaskPowerSyncRepositories(db, retractTaskContributionPowerSync);
  const instance = createTaskModule({
    ...repositories,
    userTimeContextPort: time,
    goalReadPort: goal.api,
  });
  onTestFinished(async () => {
    await worker.dispose();
    goal.dispose();
    await instance.dispose();
    close();
  });
  await instance.start();
  await worker.setForeground(true);
  const task = createOfflineTaskClient({
    instance,
    planRepository: repositories.taskPlanRepository,
    occurrenceRepository: repositories.taskOccurrenceRepository,
    userTimeContextPort: time,
    getIdentityId,
    goalApi: goal.api,
    drainGoal: worker.drain,
  });
  const client = goal.client;
  const created = data(await client.createGoal({ name: 'Training' }));
  const goalId = created.goalId;
  const kr = data(
    await client.createKeyResult(
      goalId,
      AddKeyResultSchema.parse({
        goalId,
        title: 'Distance',
        targetValue: 10,
        expectedVersion: created.goalVersion,
      }),
    ),
  );
  const keyResultId = kr.readModel.keyResults[0]!.id;
  data(await client.activateGoal(goalId, kr.goalVersion));
  const { plan } = data(
    await task.createPlan(
      CreateTaskPlanSchema.parse({
        name: 'Run',
        importance: 'Moderate',
        schedule: {
          kind: 'OneTime',
          date: new Date().toISOString().slice(0, 10),
          timing: { kind: 'AllDay' },
        },
        goalBinding: {
          goalId,
          keyResultId,
          progressRule: { mode: 'Fixed', trigger: 'EachCompletion', value: 2 },
        },
      }),
    ),
  );
  const id = data(await task.listOccurrences({ planId: plan.id }))[0]!.id;
  const detail = data(await client.getGoalWorkspace(goalId));
  const current = async () =>
    data(await client.getGoal(goalId)).keyResults?.[0]?.progress.currentValue;
  return {
    sql,
    task,
    client,
    worker,
    refresh,
    detail,
    current,
    id,
    planId: plan.id,
    setIdentity(value: string) {
      identity = value;
    },
  };
}

it('awaits offline contribution and refreshes the open detail, home and Task binding', async () => {
  const { task, client, detail, current, id, planId, sql } = await setup();
  expect(data(await task.getWorkspace(planId)).goalContext).toMatchObject({
    availability: 'Available',
    goal: { goalTitle: 'Training' },
    keyResult: { keyResultTitle: 'Distance' },
  });
  data(await task.completeOccurrence(id));
  expect(await current()).toBe(2);
  expect(detail.recentProgress).toMatchObject([{ value: 2 }]);
  expect(detail.goal.keyResults?.[0]?.progress.currentValue).toBe(2);
  expect(data(await client.getHomeSummary()).goals[0]?.progress).toBe(20);
  expect(sql.prepare('SELECT status FROM task_goal_outbox').all()).toEqual([
    { status: 'DELIVERED' },
  ]);
  data(await task.uncompleteOccurrence(id));
  expect(await current()).toBe(0);
  expect(detail.recentProgress).toHaveLength(0);
});

it('deduplicates repeated delivery and replay of the same synced source under another event id', async () => {
  const { task, worker, current, id, sql, detail } = await setup();
  data(await task.completeOccurrence(id));
  sql.exec("UPDATE task_goal_outbox SET available_at=created_at, status='PENDING'");
  await Promise.all([worker.drain(), worker.drain()]);
  expect(await current()).toBe(2);
  sql.exec(
    `UPDATE task_goal_outbox SET available_at=created_at, status='PENDING', id='replayed', payload=json_set(payload, '$.eventId', 'replayed')`,
  );
  await worker.drain();
  expect(sql.prepare('SELECT status FROM task_goal_outbox').get()).toMatchObject({
    status: 'DELIVERED',
  });
  expect(sql.prepare('SELECT value FROM goal_records').all()).toEqual([{ value: 2 }]);
  await worker.setForeground(false);
  data(await task.deleteOccurrence(id));
  await worker.setForeground(true);
  expect(detail.recentProgress).toHaveLength(0);
  expect(await current()).toBe(0);
  sql.exec("UPDATE task_goal_outbox SET available_at=created_at, status='PENDING'");
  await worker.drain();
  expect(await current()).toBe(0);
});

it('retains a failed delivery and retries on foreground recovery without replaying Task', async () => {
  const { task, worker, current, id, sql, refresh } = await setup();
  sql.exec(
    "CREATE TRIGGER fail_record BEFORE INSERT ON goal_records BEGIN SELECT RAISE(ABORT, 'offline failure'); END",
  );
  data(await task.completeOccurrence(id));
  expect(sql.prepare('SELECT status, attempts FROM task_goal_outbox').get()).toMatchObject({
    status: 'PENDING',
    attempts: 1,
  });
  expect(refresh).not.toHaveBeenCalled();
  await worker.setForeground(false);
  sql.exec('DROP TRIGGER fail_record; UPDATE task_goal_outbox SET available_at=created_at');
  await worker.drain();
  expect(await current()).toBe(0);
  await worker.setForeground(true);
  expect(await current()).toBe(2);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('rejects stale identities and stops queued and future claims on shutdown', async () => {
  const { task, worker, id, setIdentity, sql } = await setup();
  for (const value of ['', 'another']) {
    setIdentity(value);
    expect(await task.completeOccurrence(id)).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
  }
  setIdentity(owner);
  await worker.setForeground(false);
  data(await task.completeOccurrence(id));
  await Promise.all([worker.setForeground(true), worker.dispose()]);
  await worker.setForeground(true);
  await worker.drain();
  expect(sql.prepare('SELECT status FROM task_goal_outbox').get()).toMatchObject({
    status: 'PENDING',
  });
});
