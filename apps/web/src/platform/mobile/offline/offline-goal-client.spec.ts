import { AddKeyResultSchema } from '@memoflow/goal-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeGoal } from './compose-goal';
import { boundIdentity } from './offline-context';
import { createOfflineService } from './offline-service';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';

async function setup() {
  const fixture = createPowerSyncSqliteFixture();
  let identity = owner;
  const sync = vi.fn();
  const goal = await composeGoal(
    fixture.db,
    {
      async getUserTimeContext() {
        return createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
      },
    },
    boundIdentity(owner, () => identity),
    sync,
  );
  onTestFinished(() => {
    goal.dispose();
    fixture.close();
  });
  const loadHttp = vi.fn(async () => goal.client);
  const client = createOfflineService(loadHttp, () => goal.client);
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

it('reads offline lists, summary, aggregate and Workspace after editing and recording progress', async () => {
  const { client, sql, sync, loadHttp } = await setup();
  const created = data(await client.createGoal({ name: 'Training' }));
  const id = created.goalId;
  const edited = data(
    await client.updateGoal(id, { name: 'Run', expectedVersion: created.goalVersion }),
  );
  const kr = data(
    await client.createKeyResult(
      id,
      AddKeyResultSchema.parse({
        goalId: id,
        title: 'Distance',
        targetValue: 10,
        expectedVersion: edited.goalVersion,
      }),
    ),
  );
  const key = kr.readModel.keyResults[0]!.id;
  const active = data(await client.activateGoal(id, kr.goalVersion));
  const recorded = data(
    await client.createGoalRecord(id, key, { value: 2, expectedVersion: active.goalVersion }),
  );
  expect(recorded.affectedEntityIds.recordIds).toHaveLength(1);
  expect(data(await client.listGoals()).goals).toMatchObject([{ id, name: 'Run' }]);
  expect(data(await client.searchGoals({ query: 'run' })).goals).toHaveLength(1);
  expect(data(await client.getHomeSummary())).toMatchObject({ activeCount: 1, goals: [{ id }] });
  expect(data(await client.getGoal(id)).keyResults).toMatchObject([{ id: key }]);
  expect((await client.getGoalAggregateView(id)).ok).toBe(true);
  sql
    .prepare(`INSERT INTO task_plans(id, identity_id, goal_id, key_result_id, status, outcome, name, schedule)
    VALUES ('run', ?, ?, ?, 'Active', 'Open', 'Run', ?)`)
    .run(
      owner,
      id,
      key,
      JSON.stringify({ kind: 'OneTime', date: '2026-11-02', timing: { kind: 'AllDay' } }),
    );
  expect(data(await client.getGoalWorkspace(id))).toMatchObject({
    goal: { id, keyResults: [{ id: key }] },
    recentProgress: [{ value: 2 }],
    knowledgeContext: { availability: 'Unavailable' },
    taskContext: { availability: 'Available', preview: [{ taskPlanId: 'run' }] },
  });
  expect(data(await client.getGoalWorkspaceTasks(id, { keyResultId: key }))).toMatchObject({
    total: 1,
    items: [{ taskPlanId: 'run', keyResultId: key }],
  });
  expect(await client.getGoalWorkspaceKnowledge(id)).toMatchObject({
    ok: false,
    error: { code: 'SERVICE_UNAVAILABLE' },
  });
  expect(sync).toHaveBeenCalledTimes(5);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('preserves conflicts and checks active bindings before transactional relation cleanup', async () => {
  const { client, sql, sync, loadHttp } = await setup();
  const { goalId: id, goalVersion: version } = data(await client.createGoal({ name: 'Bound' }));
  sql
    .prepare(
      "INSERT INTO relations(id, identity_id, subject_type, subject_id) VALUES ('edge', ?, 'goal', ?)",
    )
    .run(owner, id);
  sql
    .prepare(
      "INSERT INTO task_plans(id, identity_id, goal_id, status, name) VALUES ('task', ?, ?, 'Active', 'Run')",
    )
    .run(owner, id);
  expect(await client.deleteGoal(id, { expectedVersion: version + 1 })).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT', context: { reason: 'GOAL_VERSION_CONFLICT' } },
  });
  expect(await client.deleteGoal(id, { expectedVersion: version })).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT', context: { reason: 'GOAL_ACTIVE_TASK_BINDINGS' } },
  });
  expect(sql.prepare('SELECT id FROM relations').all()).toHaveLength(1);
  expect(sync).toHaveBeenCalledTimes(1);
  sql.exec("UPDATE task_plans SET status='Closed'");
  expect(data(await client.deleteGoal(id, { expectedVersion: version })).goalVersion).toBe(
    version + 1,
  );
  expect(sql.prepare('SELECT id FROM relations').all()).toHaveLength(0);
  expect(sync).toHaveBeenCalledTimes(2);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('rejects reads and writes after sign-out or identity change', async () => {
  const { client, setIdentity, sync, loadHttp } = await setup();
  for (const identity of ['', crypto.randomUUID()]) {
    setIdentity(identity);
    expect(await client.listGoals()).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
    expect(await client.createGoal({ name: 'Denied' })).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
  }
  expect(sync).not.toHaveBeenCalled();
  expect(loadHttp).not.toHaveBeenCalled();
});
