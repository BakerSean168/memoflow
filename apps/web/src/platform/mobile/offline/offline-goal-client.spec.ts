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
    goal,
    db: fixture.db,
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

it('refreshes open detail projection on remote KR, record and linked task changes', async () => {
  const { client, goal, sql } = await setup();
  const created = data(await client.createGoal({ name: 'Training' }));
  const id = created.goalId;
  const kr = data(
    await client.createKeyResult(
      id,
      AddKeyResultSchema.parse({
        goalId: id,
        title: 'Distance',
        targetValue: 10,
        expectedVersion: created.goalVersion,
      }),
    ),
  );
  const key = kr.readModel.keyResults[0]!.id;
  data(await client.activateGoal(id, kr.goalVersion));

  const detail = data(await client.getGoalWorkspace(id));
  expect(detail.goal.keyResults?.[0]?.title).toBe('Distance');
  expect(detail.recentProgress).toHaveLength(0);
  expect(detail.taskContext.preview).toHaveLength(0);

  // Remote KR update landed in PowerSync SQLite.
  sql
    .prepare('UPDATE key_results SET title = ?, target_value = ? WHERE id = ?')
    .run('Weekly Distance', 20, key);
  await goal.refreshDetail();
  expect(detail.goal.keyResults?.[0]).toMatchObject({
    id: key,
    title: 'Weekly Distance',
    progress: { targetValue: 20 },
  });

  // Remote progress record change landed in PowerSync SQLite.
  const remoteRecordId = 'IGoalRecordId_550e8400-e29b-41d4-a716-446655440099';
  sql
    .prepare(
      `INSERT INTO goal_records(id, identity_id, goal_id, key_result_id, value, recorded_at, authorship, source_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, 5, '2026-11-02T08:00:00.000Z', 'Manual', NULL, '2026-11-02T08:00:00.000Z', '2026-11-02T08:00:00.000Z')`,
    )
    .run(remoteRecordId, owner, id, key);
  await goal.refreshDetail();
  expect(detail.recentProgress).toMatchObject([{ id: remoteRecordId, value: 5 }]);

  // Remote linked task change landed in PowerSync SQLite.
  sql
    .prepare(
      `INSERT INTO task_plans(id, identity_id, goal_id, key_result_id, status, outcome, name, schedule)
       VALUES ('remote-task-1', ?, ?, ?, 'Active', 'Open', 'Morning Run', ?)`,
    )
    .run(
      owner,
      id,
      key,
      JSON.stringify({ kind: 'OneTime', date: '2026-11-02', timing: { kind: 'AllDay' } }),
    );
  await goal.refreshDetail();
  expect(detail.taskContext).toMatchObject({
    availability: 'Available',
    preview: [{ taskPlanId: 'remote-task-1', name: 'Morning Run' }],
  });
});

it('drops stale refresh results when switching goals quickly or overlapping refreshes', async () => {
  const { client, goal, sql } = await setup();
  const goalA = data(await client.createGoal({ name: 'Goal A' })).goalId;
  const goalB = data(await client.createGoal({ name: 'Goal B' })).goalId;

  const detailA = data(await client.getGoalWorkspace(goalA));
  sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('Goal A updated', goalA);

  // Start a refresh for Goal A, then immediately switch to Goal B before it resolves.
  const staleRefresh = goal.refreshDetail();
  const detailB = data(await client.getGoalWorkspace(goalB));
  await staleRefresh;

  expect(detailA.goal.name).toBe('Goal A');
  expect(detailB.goal.name).toBe('Goal B');

  // Overlapping refreshes for Goal B: latest value wins even if calls finish out of order.
  sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('Goal B v2', goalB);
  const firstRefresh = goal.refreshDetail();
  sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('Goal B v3', goalB);
  const secondRefresh = goal.refreshDetail();
  await Promise.all([firstRefresh, secondRefresh]);

  expect(detailB.goal.name).toBe('Goal B v3');
});

it('ignores late refresh results after dispose or identity change', async () => {
  const { client, goal, sql, setIdentity } = await setup();
  const id = data(await client.createGoal({ name: 'Initial' })).goalId;
  const detail = data(await client.getGoalWorkspace(id));

  sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('After identity switch', id);
  const pendingIdentityRefresh = goal.refreshDetail();
  setIdentity('');
  await pendingIdentityRefresh;
  expect(detail.goal.name).toBe('Initial');

  setIdentity(owner);
  sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('After dispose', id);
  const pendingDisposeRefresh = goal.refreshDetail();
  goal.dispose();
  await pendingDisposeRefresh;
  expect(detail.goal.name).toBe('Initial');
});

it('coalesces rapid scheduled detail refreshes into a bounded query count', async () => {
  const { client, goal, db, sql } = await setup();
  const id = data(await client.createGoal({ name: 'Burst' })).goalId;
  const detail = data(await client.getGoalWorkspace(id));

  const getSpy = vi.spyOn(db, 'getOptional');
  // Measure query count for a single refresh as baseline.
  await goal.refreshDetail();
  const singleRefreshQueries = getSpy.mock.calls.filter(([query]) =>
    String(query).includes('FROM goals'),
  ).length;
  getSpy.mockClear();

  vi.useFakeTimers();
  try {
    sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('Burst v1', id);
    goal.scheduleDetailRefresh();
    goal.scheduleDetailRefresh();
    goal.scheduleDetailRefresh();
    sql.prepare('UPDATE goals SET name = ? WHERE id = ?').run('Burst final', id);
    goal.scheduleDetailRefresh();
    goal.scheduleDetailRefresh();

    expect(getSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    const goalQueries = getSpy.mock.calls.filter(([query]) => String(query).includes('FROM goals'));
    expect(goalQueries).toHaveLength(singleRefreshQueries);
    expect(detail.goal.name).toBe('Burst final');
  } finally {
    vi.useRealTimers();
    getSpy.mockRestore();
  }
});
