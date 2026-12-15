import { createTimeContext } from '@memoflow/time';
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { IElectronDatabase, IElectronDatabaseQueryResult } from '@memoflow/desktop-contracts';
import { GoalTaskBindingQueryInputSchema } from '@memoflow/reliable-messaging-contracts';
import { PowerSyncTaskBindingReadPort } from './powersync-task-binding-read-port';

const time = {
  getUserTimeContext: async () =>
    createTimeContext({ timeZone: 'America/New_York', weekStartsOn: 1 }),
};

function createDb(): IElectronDatabase {
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE IF NOT EXISTS task_plans (
    id TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'Open',
    schedule TEXT NOT NULL DEFAULT '{"kind":"OneTime","date":"2026-11-02","timing":{"kind":"AllDay"}}',
    goal_id TEXT,
    key_result_id TEXT,
    goal_progress_mode TEXT,
    goal_suggested_value REAL,
    goal_record_value REAL,
    goal_progress_trigger TEXT,
    created_at INTEGER NOT NULL,
    deleted_at TEXT
  )`);
  return {
    async execute(sql: string, parameters?: unknown[]): Promise<IElectronDatabaseQueryResult> {
      const info = sqlite.prepare(sql).run(...(parameters ?? []));
      return { rowsAffected: info.changes };
    },
    async getAll<T>(sql: string, parameters?: unknown[]): Promise<T[]> {
      return sqlite.prepare(sql).all(...(parameters ?? [])) as T[];
    },
    async getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...(parameters ?? []));
      return (row as T) ?? null;
    },
    async get<T>(sql: string, parameters?: unknown[]): Promise<T> {
      const row = sqlite.prepare(sql).get(...(parameters ?? []));
      if (!row) throw new Error('no rows');
      return row as T;
    },
  };
}

async function seedContext(db: IElectronDatabase): Promise<void> {
  await db.execute(
    `INSERT INTO task_plans
      (id, identity_id, name, status, outcome, goal_id, key_result_id,
       goal_record_value, goal_progress_trigger, created_at, deleted_at)
     VALUES
      ('t1', 'id-A', 'Goal only', 'Active', 'Open', 'goal-1', NULL, NULL, NULL, 1, NULL),
      ('t2', 'id-A', 'KR 1 link', 'Active', 'Open', 'goal-1', 'kr-1', NULL, NULL, 2, NULL),
      ('t3', 'id-A', 'KR 1 contributed', 'Closed', 'Succeeded', 'goal-1', 'kr-1', 2, 'PlanCompletion', 3, NULL),
      ('t4', 'id-A', 'KR 2 paused', 'Paused', 'Open', 'goal-1', 'kr-2', NULL, NULL, 4, NULL),
      ('t5', 'id-A', 'Soft deleted', 'Active', 'Open', 'goal-1', 'kr-1', NULL, NULL, 5, '2026-09-12T00:00:00.000Z'),
      ('t6', 'id-B', 'Foreign identity', 'Active', 'Open', 'goal-1', NULL, NULL, NULL, 6, NULL)`,
  );
}

describe('PowerSyncTaskBindingReadPort', () => {
  it('counts live Goal bindings with identity isolation, excluding Closed history', async () => {
    const db = createDb();
    await seedContext(db);
    const port = new PowerSyncTaskBindingReadPort(db, time);

    // t1 Active + t2 Active + t4 Paused block Goal soft-delete; t3 Closed is
    // history and t5 is soft-deleted, so neither counts.
    await expect(
      port.checkActiveTaskBindings({ identityId: 'id-A', goalId: 'goal-1' }),
    ).resolves.toEqual({
      hasActiveBindings: true,
      activeCount: 3,
      activeBindings: [
        { taskPlanId: 't4', title: 'KR 2 paused', status: 'Paused' },
        { taskPlanId: 't2', title: 'KR 1 link', status: 'Active' },
        { taskPlanId: 't1', title: 'Goal only', status: 'Active' },
      ],
    });
    await expect(
      port.checkActiveTaskBindings({ identityId: 'id-B', goalId: 'goal-1' }),
    ).resolves.toEqual({
      hasActiveBindings: true,
      activeCount: 1,
      activeBindings: [{ taskPlanId: 't6', title: 'Foreign identity', status: 'Active' }],
    });
    await expect(
      port.checkActiveTaskBindings({ identityId: 'id-A', goalId: 'goal-x' }),
    ).resolves.toEqual({ hasActiveBindings: false, activeCount: 0, activeBindings: [] });

    expect(GoalTaskBindingQueryInputSchema.parse({ identityId: 'i', goalId: 'g' })).toBeTruthy();
    await expect(
      port.checkActiveTaskBindings({ identityId: '', goalId: 'g' } as never),
    ).rejects.toThrow();
  });

  it('lists Goal context with bounded pagination and never leaks another identity', async () => {
    const db = createDb();
    await seedContext(db);
    const port = new PowerSyncTaskBindingReadPort(db, time);

    await db.execute('UPDATE task_plans SET schedule = ? WHERE id = ?', [
      JSON.stringify({
        kind: 'Recurring',
        startDate: '2026-11-02',
        timing: { kind: 'AllDay' },
        recurrence: { frequency: 'Daily', interval: 1, byWeekday: [], end: { kind: 'Never' } },
      }),
      't2',
    ]);
    const page = await port.listTasksByGoal('id-A', 'goal-1', { limit: 2, offset: 1 });
    expect(page).toMatchObject({ total: 4, limit: 2, offset: 1 });
    expect(page.items.map((item) => item.taskPlanId)).toEqual(['t3', 't2']);
    expect(page.items.map((item) => item.dueAt)).toEqual([
      Date.parse('2026-11-03T04:59:59.999Z'),
      null,
    ]);
  });

  it('scopes Key Result queries through the owning Goal', async () => {
    const db = createDb();
    await seedContext(db);
    await db.execute(
      `INSERT INTO task_plans
        (id, identity_id, name, status, outcome, goal_id, key_result_id,
         goal_record_value, goal_progress_trigger, created_at, deleted_at)
       VALUES ('t7', 'id-A', 'Same KR id, other goal', 'Active', 'Open', 'goal-2', 'kr-1', NULL, NULL, 7, NULL)`,
    );
    const port = new PowerSyncTaskBindingReadPort(db, time);

    const page = await port.listTasksByKeyResult('id-A', 'goal-1', 'kr-1');
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.taskPlanId)).toEqual(['t3', 't2']);
  });

  it('projects Prompt as a KR link without claiming automatic contribution', async () => {
    const db = createDb();
    await db.execute(`INSERT INTO task_plans (id, identity_id, name, status, goal_id, key_result_id, goal_progress_mode, goal_suggested_value, goal_progress_trigger, created_at)
      VALUES ('prompt', 'id-A', 'Measure temperature', 'Active', 'goal-1', 'kr-1', 'Prompt', -2, 'EachCompletion', 1)`);
    const port = new PowerSyncTaskBindingReadPort(db, time);
    const page = await port.listTasksByKeyResult('id-A', 'goal-1', 'kr-1');
    expect(page.items[0]).toMatchObject({ keyResultId: 'kr-1', hasContribution: false });
    expect(await port.getTaskGoalContextSummary('id-A', 'goal-1')).toMatchObject({
      total: 1,
      goalLevel: 0,
      byKeyResult: [{ keyResultId: 'kr-1', total: 1, active: 1 }],
    });
  });

  it('summarizes Goal-level and KR-level Task context without hydrating all Task aggregates', async () => {
    const db = createDb();
    await seedContext(db);
    const port = new PowerSyncTaskBindingReadPort(db, time);

    await expect(port.getTaskGoalContextSummary('id-A', 'goal-1')).resolves.toEqual({
      total: 4,
      active: 2,
      completed: 1,
      goalLevel: 1,
      byKeyResult: [
        { keyResultId: 'kr-1', total: 2, active: 1 },
        { keyResultId: 'kr-2', total: 1, active: 0 },
      ],
    });
  });
});
