import { describe, expect, it } from 'vitest';
import { executeCrudBatch, type CrudOperation } from './crud-executor.js';

/**
 * ADR-128 convergence: contribution facts merge by causal version outside
 * the Goal version guard, derived caches are recomputed from merged facts,
 * and two devices completing one occurrence each converge on plan success.
 */

const IDENTITY_ID = 'identity-1';
type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      const condition = value as Row;
      if ('lt' in condition) return Number(row[key]) < Number(condition.lt);
      if ('in' in condition) return (condition.in as unknown[]).includes(row[key]);
      return false;
    }
    return row[key] === value;
  });
}

function table(rows: Row[] = []) {
  return {
    rows,
    async findFirst({ where }: { where: Row }) {
      return rows.find((row) => matches(row, where)) ?? null;
    },
    async findMany({ where }: { where: Row }) {
      return rows.filter((row) => matches(row, where));
    },
    async create({ data }: { data: Row }) {
      rows.push({ ...data });
      return data;
    },
    async createMany({ data }: { data: Row }) {
      if (rows.some((row) => row.id === data.id)) return { count: 0 };
      rows.push({ ...data });
      return { count: 1 };
    },
    async update({ where, data }: { where: Row; data: Row }) {
      const row = rows.find((item) => matches(item, where));
      if (!row) throw new Error('row not found');
      Object.assign(row, data);
      return row;
    },
    async updateMany({ where, data }: { where: Row; data: Row }) {
      let count = 0;
      for (const row of rows) {
        if (matches(row, where)) {
          Object.assign(row, data);
          count += 1;
        }
      }
      return { count };
    },
    async deleteMany({ where }: { where: Row }) {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (matches(rows[i], where)) rows.splice(i, 1);
      }
      return { count: before - rows.length };
    },
    async upsert({ where, create, update }: { where: Row; create: Row; update: Row }) {
      const row = rows.find((item) => matches(item, where));
      if (row) Object.assign(row, update);
      else rows.push({ ...create });
      return row ?? create;
    },
  };
}

function createDb() {
  const tx = {
    goal: table([{ id: 'goal-1', identityId: IDENTITY_ID, name: 'Goal', version: 5 }]),
    keyResult: table([
      {
        id: 'kr-1',
        identityId: IDENTITY_ID,
        goalId: 'goal-1',
        aggregationMethod: 'Sum',
        initialValue: 0,
        trackingBaseValue: 0,
        targetValue: 10,
        currentValue: 0,
        unit: 'tasks',
      },
    ]),
    goalRecord: table(),
    goalContributionRetraction: table(),
    taskPlan: table(),
    taskOccurrence: table(),
  };
  return {
    tx,
    async upload(ops: CrudOperation[]) {
      await executeCrudBatch(
        {
          async $transaction<T>(callback: (value: typeof tx) => Promise<T>) {
            return callback(tx);
          },
        } as never,
        IDENTITY_ID,
        [{ ops }],
      );
    },
  };
}

function contributionPut(sourceVersion: number, value = 2): CrudOperation {
  return {
    op: 'PUT',
    type: 'goal_records',
    id: 'record-occ-1',
    data: {
      identity_id: IDENTITY_ID,
      goal_id: 'goal-1',
      key_result_id: 'kr-1',
      value,
      note: '任务实例完成: Ship',
      authorship: 'TaskAutomatic',
      source_type: 'TASK_INSTANCE',
      source_id: 'occ-1',
      source_version: sourceVersion,
      retracted_at: null,
      recorded_at: '2026-12-13T00:00:00.000Z',
      created_at: '2026-12-13T00:00:00.000Z',
      updated_at: '2026-12-13T00:00:00.000Z',
    },
  };
}

describe('goal/task fact sync (ADR-128)', () => {
  it('offline completion does not conflict with a Web Goal edit and is not lost', async () => {
    const db = createDb();
    // Web edited the Goal (version 5 -> 6) while Desktop was offline; the
    // Desktop batch still carries its stale KR cache and the contribution.
    await db.upload([
      { op: 'PATCH', type: 'goals', id: 'goal-1', data: { version: 6, name: 'Renamed' } },
      contributionPut(2),
      { op: 'PATCH', type: 'key_results', id: 'kr-1', data: { current_value: 999 } },
    ]);
    expect(db.tx.goal.rows[0]).toMatchObject({ version: 6, name: 'Renamed' });
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    // Uploaded absolute cache (999) is stripped; projection recomputes 2.
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
  });

  it('duplicate contribution upload settles only once', async () => {
    const db = createDb();
    await db.upload([contributionPut(2)]);
    await db.upload([contributionPut(2)]);
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
  });

  it('a retraction marker rejects a late apply; a newer completion reactivates', async () => {
    const db = createDb();
    await db.upload([
      {
        op: 'PUT',
        type: 'goal_contribution_retractions',
        id: 'marker-occ-1',
        data: {
          identity_id: IDENTITY_ID,
          source_type: 'TASK_INSTANCE',
          source_id: 'occ-1',
          source_version: 3,
          retracted_at: '2026-12-13T01:00:00.000Z',
          created_at: '2026-12-13T01:00:00.000Z',
          updated_at: '2026-12-13T01:00:00.000Z',
        },
      },
    ]);
    // Late apply from the earlier completion (version 2) must not count.
    await db.upload([contributionPut(2)]);
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0].retractedAt).not.toBeNull();
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
    // Re-completion (version 4) reactivates the same deterministic fact.
    await db.upload([contributionPut(4)]);
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0].retractedAt).toBeNull();
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
  });

  it('two devices each completing one occurrence converge on plan success', async () => {
    const db = createDb();
    db.tx.taskPlan.rows.push({
      id: 'plan-1',
      identityId: IDENTITY_ID,
      name: 'Ship',
      status: 'Active',
      outcome: 'Open',
      version: 1,
      goalId: 'goal-1',
      keyResultId: 'kr-1',
      goalProgressMode: 'Fixed',
      goalProgressTrigger: 'PlanCompletion',
      goalRecordValue: 3,
      schedule: {
        kind: 'Recurring',
        startDate: '2026-12-13',
        timing: { kind: 'AllDay' },
        recurrence: {
          frequency: 'Daily',
          interval: 1,
          byWeekday: [],
          end: { kind: 'Count', count: 2 },
        },
      },
      deletedAt: null,
    });
    db.tx.taskOccurrence.rows.push(
      {
        id: 'occ-1',
        planId: 'plan-1',
        identityId: IDENTITY_ID,
        occurrenceKey: 'plan-1:2026-12-13',
        status: 'Pending',
        version: 1,
        deletedAt: null,
      },
      {
        id: 'occ-2',
        planId: 'plan-1',
        identityId: IDENTITY_ID,
        occurrenceKey: 'plan-1:2026-12-14',
        status: 'Pending',
        version: 1,
        deletedAt: null,
      },
    );

    // Device A completes occ-1; locally the plan is still Open.
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Completed', version: 2 },
      },
    ]);
    expect(db.tx.taskPlan.rows[0].outcome).toBe('Open');
    expect(db.tx.goalRecord.rows).toHaveLength(0);

    // Device B completes occ-2; merged facts now succeed the plan and the
    // deterministic PlanCompletion contribution materializes server-side.
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-2',
        data: { status: 'Completed', version: 2 },
      },
    ]);
    expect(db.tx.taskPlan.rows[0]).toMatchObject({
      outcome: 'Succeeded',
      status: 'Closed',
      version: 1,
      closedAt: expect.any(Date),
    });
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0]).toMatchObject({
      sourceType: 'TASK_TEMPLATE',
      sourceId: 'plan-1',
      value: 3,
      retractedAt: null,
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(3);

    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-2',
        data: { status: 'Pending', version: 3 },
      },
    ]);
    expect(db.tx.taskPlan.rows[0]).toMatchObject({
      outcome: 'Open',
      status: 'Active',
      closedAt: null,
      version: 1,
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);

    await db.upload([
      {
        op: 'PATCH',
        type: 'task_plans',
        id: 'plan-1',
        data: {
          status: 'Closed',
          outcome: 'Abandoned',
          abandoned_reason: 'End plan',
          closed_at: '2026-12-14T01:00:00.000Z',
          version: 2,
        },
      },
    ]);
    expect(db.tx.taskPlan.rows[0]).toMatchObject({
      outcome: 'Abandoned',
      status: 'Closed',
      abandonedReason: 'End plan',
      version: 2,
    });
  });

  it('offline completion syncing late loses to an online uncomplete, no ghost contribution', async () => {
    const db = createDb();
    db.tx.taskPlan.rows.push({
      id: 'plan-1',
      identityId: IDENTITY_ID,
      name: 'Ship',
      status: 'Active',
      outcome: 'Open',
      version: 1,
      goalId: 'goal-1',
      keyResultId: 'kr-1',
      goalProgressMode: 'Fixed',
      goalProgressTrigger: 'EachCompletion',
      goalRecordValue: 2,
      schedule: { kind: 'OneTime', date: '2026-12-13', timing: { kind: 'AllDay' } },
      deletedAt: null,
    });
    db.tx.taskOccurrence.rows.push({
      id: 'occ-1',
      planId: 'plan-1',
      identityId: IDENTITY_ID,
      occurrenceKey: 'plan-1:2026-12-13',
      status: 'Pending',
      version: 1,
      deletedAt: null,
    });

    // Online device completes (v2) then uncompletes (v3) with its marker.
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Completed', version: 2 },
      },
      contributionPut(2),
    ]);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Pending', version: 3 },
      },
      {
        op: 'PUT',
        type: 'goal_contribution_retractions',
        id: 'marker-occ-1',
        data: {
          identity_id: IDENTITY_ID,
          source_type: 'TASK_INSTANCE',
          source_id: 'occ-1',
          source_version: 3,
          retracted_at: '2026-12-13T02:00:00.000Z',
          created_at: '2026-12-13T02:00:00.000Z',
          updated_at: '2026-12-13T02:00:00.000Z',
        },
      },
    ]);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);

    // Offline device syncs its earlier completion (v2) late: the uncomplete
    // wins, the batch is accepted, and no ghost contribution reappears.
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Completed', version: 2 },
      },
      contributionPut(2),
    ]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Pending', version: 3 });
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0].retractedAt).not.toBeNull();
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
  });
});
