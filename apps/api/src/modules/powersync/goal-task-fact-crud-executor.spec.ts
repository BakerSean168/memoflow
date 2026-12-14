import { GoalRecord } from '@memoflow/goal';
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
    taskPlanHistory: table(),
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

/**
 * Wraps the retraction table so a second upload sees the pre-insert state its
 * own transaction read: `reopenSnapshot` makes the next `findFirst` miss once,
 * modelling two devices whose pre-flight lookup both ran before either insert.
 * `createMany` keeps Prisma's `skipDuplicates` contract, so a duplicate
 * natural key is a skipped insert rather than a P2002 that aborts the batch.
 */
function racingRetractionStore(rows: Row[]) {
  let staleLookups = 0;
  const delegate = {
    rows,
    async findFirst({ where }: { where: Row }) {
      if (staleLookups > 0) {
        staleLookups -= 1;
        return null;
      }
      return rows.find((row) => matches(row, where)) ?? null;
    },
    async findMany({ where }: { where: Row }) {
      return rows.filter((row) => matches(row, where));
    },
    async createMany({ data }: { data: Row }) {
      if (
        rows.some(
          (row) =>
            row.id === data.id ||
            (row.identityId === data.identityId &&
              row.sourceType === data.sourceType &&
              row.sourceId === data.sourceId),
        )
      )
        return { count: 0 };
      rows.push({ ...data });
      return { count: 1 };
    },
    async create({ data }: { data: Row }) {
      if (
        rows.some(
          (row) =>
            row.id === data.id ||
            (row.identityId === data.identityId &&
              row.sourceType === data.sourceType &&
              row.sourceId === data.sourceId),
        )
      )
        throw Object.assign(new Error('unique constraint'), { code: 'P2002' });
      rows.push({ ...data });
      return data;
    },
    async update({ where, data }: { where: Row; data: Row }) {
      const row = rows.find((item) => matches(item, where));
      if (!row) throw new Error('row not found');
      Object.assign(row, data);
      return row;
    },
  };
  return { delegate, reopenSnapshot: () => (staleLookups += 1) };
}

function contributionPut(sourceVersion: number, value = 2): CrudOperation {
  return {
    op: 'PUT',
    type: 'goal_records',
    id: GoalRecord.contributionId(IDENTITY_ID, 'TASK_INSTANCE', 'occ-1'),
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

const recordedAt = Date.parse('2026-12-13T00:00:00.000Z');
function completionFact(
  trigger: 'EachCompletion' | 'PlanCompletion' | 'Prompt' | null,
  when = recordedAt,
  keyResultId = 'kr-1',
  value = 2,
) {
  return JSON.stringify({
    kind: 'Completed',
    recordedAt: when,
    ...(trigger
      ? {
          goalSnapshot: {
            taskTitle: 'Ship',
            goalBinding: {
              goalId: 'goal-1',
              keyResultId,
              progressRule:
                trigger === 'Prompt'
                  ? { mode: 'Prompt', trigger: 'EachCompletion', suggestedValue: 42 }
                  : { mode: 'Fixed', trigger, value },
            },
            ...(trigger === 'Prompt' ? { goalMeasurement: { value, note: 'measured' } } : {}),
          },
        }
      : {}),
  });
}

function singlePlan() {
  const db = createDb();
  db.tx.keyResult.rows.push({ ...db.tx.keyResult.rows[0], id: 'kr-2' });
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
    result: null,
    deletedAt: null,
  });
  return db;
}

const rebind: CrudOperation = {
  op: 'PATCH',
  type: 'task_plans',
  id: 'plan-1',
  data: { version: 2, key_result_id: 'kr-2', goal_record_value: 9, name: 'Renamed' },
};
function completed(result: string, version = 2): CrudOperation {
  return {
    op: 'PATCH',
    type: 'task_occurrences',
    id: 'occ-1',
    data: { status: 'Completed', version, result },
  };
}
const retire: CrudOperation = {
  op: 'PATCH',
  type: 'task_occurrences',
  id: 'occ-1',
  old: { version: 1, identity_id: IDENTITY_ID, status: 'Pending' },
  data: { status: 'Retired', deleted_at: new Date(recordedAt + 10).toISOString() },
};
const regenerate: CrudOperation = {
  op: 'PATCH',
  type: 'task_occurrences',
  id: 'occ-1',
  old: { version: 1, identity_id: IDENTITY_ID, status: 'Retired' },
  data: { status: 'Pending', deleted_at: null, schedule_timing: '{"kind":"AllDay"}' },
};

describe('goal/task fact sync (ADR-128)', () => {
  it.each(['EachCompletion', 'PlanCompletion'] as const)(
    'accepts late completion after permanent deletion and skips stale %s projections',
    async (trigger) => {
      const db = singlePlan();
      const { goal, keyResult, taskPlan, taskOccurrence, goalRecord } = db.tx;
      Object.assign(taskPlan.rows[0], { goalId: null, keyResultId: null });
      goal.rows[0].id = 'live-goal';
      keyResult.rows.splice(0, 1);
      keyResult.rows[0].goalId = 'live-goal';
      const create = goalRecord.create;
      goalRecord.create = async ({ data }) => {
        if (!keyResult.rows.some((row) => row.id === data.keyResultId)) {
          throw Object.assign(new Error('GoalRecord foreign key'), { code: 'P2003' });
        }
        return create({ data });
      };
      const sibling = contributionPut(2, 7);
      sibling.id = GoalRecord.contributionId(IDENTITY_ID, 'TASK_INSTANCE', 'occ-2');
      Object.assign(sibling.data!, {
        source_id: 'occ-2',
        goal_id: 'live-goal',
        key_result_id: 'kr-2',
      });
      const result = completionFact(trigger);
      await db.upload([
        completed(result),
        ...(trigger === 'EachCompletion' ? [contributionPut(2)] : []),
        sibling,
      ]);
      expect(taskOccurrence.rows[0]).toMatchObject({ status: 'Completed', result });
      expect(taskPlan.rows[0]).toMatchObject({ status: 'Closed', outcome: 'Succeeded' });
      for (const version of [2, 3]) {
        await db.upload([
          {
            op: 'PATCH',
            type: 'task_plans',
            id: 'plan-1',
            data: { version, name: `edit-${version}` },
          },
        ]);
        expect(taskPlan.rows[0].name).toBe(`edit-${version}`);
        expect(goalRecord.rows).toMatchObject([{ sourceId: 'occ-2', value: 7 }]);
        expect(keyResult.rows[0].currentValue).toBe(7);
      }
    },
  );

  it('ignores missing, mismatched and foreign targets without retracting a newer live binding', async () => {
    const db = singlePlan();
    await db.upload([contributionPut(4)]);
    db.tx.goal.rows.push({ id: 'other', identityId: IDENTITY_ID });
    db.tx.keyResult.rows[1].identityId = 'foreign';
    for (const [goalId, keyResultId] of [
      ['goal-1', 'gone'],
      ['other', 'kr-1'],
      ['goal-1', 'kr-2'],
    ]) {
      for (const version of [3, 5]) {
        const stale = contributionPut(version);
        Object.assign(stale.data!, { goal_id: goalId, key_result_id: keyResultId });
        await db.upload([stale]);
      }
    }
    expect(db.tx.goalRecord.rows).toMatchObject([{ sourceVersion: 4, retractedAt: null }]);
    expect(db.tx.goalContributionRetraction.rows).toEqual([]);
  });

  it.each(['completion-first', 'pause-first', 'reschedule-first'] as const)(
    'keeps execution evidence and sibling edits across offline schedule retirement (%s)',
    async (order) => {
      const db = singlePlan();
      const result = JSON.stringify({
        ...JSON.parse(completionFact('EachCompletion')),
        actualDurationMinutes: 17,
        note: 'reviewed',
      });
      const completion = completed(result);
      completion.data!.checklist_state = '[{"id":"done","checked":true}]';
      if (order === 'completion-first') await db.upload([completion]);
      await db.upload([
        retire,
        { op: 'PATCH', type: 'task_plans', id: 'plan-1', data: { name: 'Updated', version: 2 } },
      ]);
      if (order === 'reschedule-first') await db.upload([regenerate]);
      if (order !== 'completion-first') await db.upload([completion]);
      await db.upload([retire, regenerate]);
      expect(db.tx.taskOccurrence.rows).toMatchObject([
        {
          status: 'Completed',
          result,
          checklistState: completion.data!.checklist_state,
          deletedAt: null,
          version: 2,
        },
      ]);
      expect(db.tx.taskPlan.rows[0]).toMatchObject({
        name: 'Updated',
        status: 'Closed',
        outcome: 'Succeeded',
      });
      expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
      expect(db.tx.goalRecord.rows).toHaveLength(1);
    },
  );
  it('retires only the observed open slot; regeneration cannot reset another execution revision', async () => {
    const db = singlePlan();
    await db.upload([retire]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Retired', version: 1 });
    expect(db.tx.taskOccurrence.rows[0].deletedAt).toBeTruthy();
    await db.upload([regenerate]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      status: 'Pending',
      version: 1,
      deletedAt: null,
    });
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { version: 2, status: 'InProgress' },
      },
    ]);
    await db.upload([retire, regenerate]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      status: 'InProgress',
      version: 2,
      deletedAt: null,
    });
  });

  it('ignores a late Missed transition on a retired slot instead of reviving it', async () => {
    const db = singlePlan();
    await db.upload([retire]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Retired', version: 1 });
    // Device A was offline while the plan withdrew this slot and still holds
    // the pre-withdrawal Pending state, so its Mark Missed uploads version 2.
    const missed: CrudOperation = {
      op: 'PATCH',
      type: 'task_occurrences',
      id: 'occ-1',
      data: {
        status: 'Missed',
        version: 2,
        result: JSON.stringify({ kind: 'Missed', recordedAt, reason: null }),
      },
    };
    await db.upload([missed]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      status: 'Retired',
      version: 1,
      deletedAt: expect.anything(),
    });
    expect(db.tx.taskPlan.rows[0]).toMatchObject({ outcome: 'Open', status: 'Active' });
    expect(db.tx.goalRecord.rows).toEqual([]);
    // A plain Pending echo is equally not an execution and stays ignored.
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Pending', version: 3 },
      },
    ]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Retired', version: 1 });
    expect(db.tx.taskPlan.rows[0]).toMatchObject({ outcome: 'Open', status: 'Active' });
    // Real execution evidence still reopens the withdrawn slot.
    await db.upload([completed(completionFact('EachCompletion'), 4)]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      status: 'Completed',
      version: 4,
      deletedAt: null,
    });
    expect(db.tx.taskPlan.rows[0]).toMatchObject({ outcome: 'Succeeded', status: 'Closed' });
  });

  it.each(['rebind-first', 'completion-first', 'outbox-first'] as const)(
    'reconstructs the original completion and never redirects on retry (%s)',
    async (order) => {
      const db = singlePlan();
      const completion = completed(completionFact('EachCompletion'));
      if (order === 'outbox-first') await db.upload([contributionPut(2)]);
      for (const op of order === 'completion-first' ? [completion, rebind] : [rebind, completion]) {
        await db.upload([op]);
      }
      const assertOnce = () => {
        expect(db.tx.goalRecord.rows).toHaveLength(1);
        expect(db.tx.goalRecord.rows[0]).toMatchObject({
          id: GoalRecord.contributionId(IDENTITY_ID, 'TASK_INSTANCE', 'occ-1'),
          goalId: 'goal-1',
          keyResultId: 'kr-1',
          value: 2,
          sourceId: 'occ-1',
          sourceVersion: 2,
          note: '任务实例完成: Ship',
          recordedAt: new Date(recordedAt).toISOString(),
        });
        expect(db.tx.keyResult.rows.map((r) => r.currentValue)).toEqual([2, 0]);
      };
      assertOnce();
      await db.upload([contributionPut(2), completion]);
      assertOnce();
    },
  );
  it.each([true, false])(
    'never invents a contribution for a formerly unbound completion (rebind first = %s)',
    async (first) => {
      const db = singlePlan();
      Object.assign(db.tx.taskPlan.rows[0], {
        goalId: null,
        keyResultId: null,
        goalProgressMode: null,
        goalProgressTrigger: null,
        goalRecordValue: null,
      });
      const bind = {
        ...rebind,
        data: {
          ...rebind.data,
          goal_id: 'goal-1',
          goal_progress_mode: 'Fixed',
          goal_progress_trigger: 'EachCompletion',
        },
      };
      const completion = completed(completionFact(null));
      for (const op of first ? [bind, completion] : [completion, bind]) await db.upload([op]);
      expect(db.tx.goalRecord.rows).toEqual([]);
      expect(db.tx.keyResult.rows.map((r) => r.currentValue)).toEqual([0, 0]);
    },
  );
  it('keeps original Prompt measurements, blocks equal/older completions, and moves only a real re-completion', async () => {
    const db = singlePlan();
    await db.upload([completed(completionFact('Prompt', recordedAt, 'kr-1', -2))]);
    expect(db.tx.goalRecord.rows[0]).toMatchObject({
      value: -2,
      note: 'measured',
      authorship: 'TaskUserMeasurement',
    });
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { version: 3, status: 'Pending', result: null },
      },
    ]);
    await db.upload([contributionPut(2), contributionPut(3)]);
    expect(db.tx.keyResult.rows.map((r) => r.currentValue)).toEqual([0, 0]);
    await db.upload([
      rebind,
      completed(completionFact('EachCompletion', recordedAt + 100, 'kr-2', 9), 4),
    ]);
    await db.upload([contributionPut(3)]);
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0]).toMatchObject({
      keyResultId: 'kr-2',
      value: 9,
      sourceVersion: 4,
      recordedAt: new Date(recordedAt + 100).toISOString(),
      retractedAt: null,
    });
    expect(db.tx.keyResult.rows.map((r) => r.currentValue)).toEqual([0, 9]);
  });

  it('keeps an accepted completion and unrelated facts when a pending cleanup arrives late', async () => {
    const db = singlePlan();
    await db.upload([completed(completionFact('EachCompletion'))]);
    const sibling = contributionPut(2, 3);
    sibling.id = GoalRecord.contributionId(IDENTITY_ID, 'TASK_INSTANCE', 'other');
    sibling.data = { ...sibling.data, source_id: 'other' };
    await db.upload([
      sibling,
      {
        op: 'DELETE',
        type: 'task_occurrences',
        id: 'occ-1',
        old: { version: 1, status: 'Pending' },
      },
    ]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      status: 'Completed',
      version: 2,
      deletedAt: null,
    });
    expect(db.tx.goalRecord.rows).toHaveLength(2);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(5);
    expect(db.tx.taskPlan.rows[0].outcome).toBe('Succeeded');
  });

  it('retracts the original measurement only when the observed completion itself was removed', async () => {
    const db = singlePlan();
    await db.upload([completed(completionFact('EachCompletion'))]);
    await db.upload([
      {
        op: 'DELETE',
        type: 'task_occurrences',
        id: 'occ-1',
        old: { version: 2, status: 'Pending' },
      },
    ]);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
    await db.upload([
      {
        op: 'DELETE',
        type: 'task_occurrences',
        id: 'occ-1',
        old: { version: 2, status: 'Completed' },
      },
    ]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ deletedAt: expect.any(Date), version: 3 });
    expect(db.tx.goalRecord.rows[0]).toMatchObject({
      sourceVersion: 3,
      retractedAt: expect.any(String),
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
  });

  it('retains a causal tombstone instead of resurrecting a removed slot on a late completion', async () => {
    const db = singlePlan();
    await db.upload([
      {
        op: 'DELETE',
        type: 'task_occurrences',
        id: 'occ-1',
        old: { version: 1, status: 'Pending' },
      },
    ]);
    await db.upload([completed(completionFact('EachCompletion')), contributionPut(2)]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      version: 2,
      status: 'Pending',
      deletedAt: expect.any(Date),
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
  });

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

  it('merges concurrent retraction tombstones into one row without quarantining the batch', async () => {
    const db = singlePlan();
    await db.upload([completed(completionFact('EachCompletion'))]);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
    // Both devices retract the same occurrence from the same observed state,
    // so both pre-flight lookups miss before either insert lands (P2002 race).
    const markers = racingRetractionStore(db.tx.goalContributionRetraction.rows);
    db.tx.goalContributionRetraction = markers.delegate as never;
    const retract = (sourceVersion: number): CrudOperation[] => [
      {
        op: 'PUT',
        type: 'goal_contribution_retractions',
        id: GoalRecord.retractionId(IDENTITY_ID, 'TASK_INSTANCE', 'occ-1'),
        data: {
          identity_id: IDENTITY_ID,
          source_type: 'TASK_INSTANCE',
          source_id: 'occ-1',
          source_version: sourceVersion,
          retracted_at: new Date(recordedAt + sourceVersion).toISOString(),
        },
      },
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        old: { identity_id: IDENTITY_ID, version: 2, status: 'Completed' },
        data: { status: 'Pending', version: 3, result: null },
      },
    ];
    await db.upload(retract(3));
    // Device B's transaction read the pre-insert state before A committed.
    markers.reopenSnapshot();
    await db.upload(retract(4));
    const occurrenceMarkers = db.tx.goalContributionRetraction.rows.filter(
      (row) => row.sourceType === 'TASK_INSTANCE' && row.sourceId === 'occ-1',
    );
    expect(occurrenceMarkers).toHaveLength(1);
    expect(occurrenceMarkers[0]).toMatchObject({ sourceVersion: 4 });
    // No natural key was duplicated by the race (the plan-level settlement
    // marker for the same batch is a distinct source and stays single too).
    const sourceKeys = db.tx.goalContributionRetraction.rows.map(
      (row) => `${row.sourceType}:${row.sourceId}`,
    );
    expect(new Set(sourceKeys).size).toBe(sourceKeys.length);
    // The sibling uncomplete in each batch survived: nothing was quarantined.
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Pending', version: 3 });
    const occurrenceContribution = db.tx.goalRecord.rows.filter(
      (row) => row.sourceType === 'TASK_INSTANCE' && row.sourceId === 'occ-1',
    );
    expect(occurrenceContribution).toHaveLength(1);
    expect(occurrenceContribution[0]).toMatchObject({ retractedAt: expect.anything() });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
  });

  it('keeps the highest marker even while already retracted and rejects a same-version replay', async () => {
    const db = createDb();
    const marker = (version: number): CrudOperation => ({
      op: 'PUT',
      type: 'goal_contribution_retractions',
      id: 'marker-occ-1',
      data: {
        source_type: 'TASK_INSTANCE',
        source_id: 'occ-1',
        source_version: version,
        retracted_at: new Date(recordedAt + version).toISOString(),
      },
    });
    await db.upload([contributionPut(2), marker(3), marker(5)]);
    await db.upload([contributionPut(4), contributionPut(5), marker(3)]);
    expect(db.tx.goalRecord.rows[0].sourceVersion).toBe(5);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
    await db.upload([contributionPut(6, 7), marker(5), contributionPut(6, 7)]);
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(7);
  });

  it('retains an explicit removal and retracts an out-of-order EachCompletion without resurrection', async () => {
    const db = singlePlan();
    const done = completed(completionFact('EachCompletion'));
    await db.upload([done]);
    const remove: CrudOperation = {
      op: 'PATCH',
      type: 'task_occurrences',
      id: 'occ-1',
      old: { identity_id: IDENTITY_ID, version: 2, status: 'Completed' },
      data: { deleted_at: new Date(recordedAt + 100).toISOString(), version: 3 },
    };
    await db.upload([remove]);
    await db.upload([done, contributionPut(2), remove]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
      deletedAt: expect.anything(),
      version: 3,
    });
    expect(db.tx.goalRecord.rows[0]).toMatchObject({
      retractedAt: expect.anything(),
      sourceVersion: 3,
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
    expect(db.tx.taskPlan.rows[0].outcome).toBe('Open');
  });
  it.each([true, false])(
    'a permanent exception beats retirement and later high-version measurements (retire first=%s)',
    async (first) => {
      const db = singlePlan();
      const remove: CrudOperation = {
        op: 'PATCH',
        id: 'occ-1',
        type: 'task_occurrences',
        old: { identity_id: IDENTITY_ID, status: 'Pending', version: 1 },
        data: { deleted_at: new Date(recordedAt + 100).toISOString(), version: 2 },
      };
      await db.upload(first ? [retire, remove] : [remove, retire]);
      await db.upload([
        regenerate,
        completed(completionFact('EachCompletion'), 4),
        contributionPut(4),
      ]);
      expect(db.tx.taskOccurrence.rows[0]).toMatchObject({
        status: 'Pending',
        deletedAt: expect.anything(),
        version: 2,
      });
      expect(db.tx.goalRecord.rows[0]).toMatchObject({
        retractedAt: expect.anything(),
        sourceVersion: 4,
      });
      expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
    },
  );
  it('counts only closed calendar pause windows when projecting PlanCompletion, including split uploads', async () => {
    const db = singlePlan();
    db.tx.taskPlan.rows[0].schedule = {
      kind: 'Recurring',
      startDate: '2026-12-13',
      timing: { kind: 'AllDay' },
      recurrence: {
        frequency: 'Daily',
        interval: 1,
        byWeekday: [],
        end: { kind: 'Count', count: 3 },
      },
    };
    db.tx.taskOccurrence.rows.push({
      ...db.tx.taskOccurrence.rows[0],
      id: 'occ-3',
      occurrenceKey: 'plan-1:2026-12-15',
    });
    db.tx.taskPlanHistory.rows.push({
      identityId: IDENTITY_ID,
      id: 'pause-1',
      planId: 'plan-1',
      action: 'pause-window',
      changes: JSON.stringify({ from: '2026-12-14', resume: null }),
    });
    await db.upload([
      completed(completionFact('PlanCompletion', recordedAt, 'kr-1', 3)),
      { ...completed(completionFact('PlanCompletion', recordedAt + 10, 'kr-1', 3)), id: 'occ-3' },
    ]);
    expect(db.tx.taskPlan.rows[0].outcome).toBe('Open');
    const resumed: CrudOperation = {
      op: 'PATCH',
      id: 'pause-1',
      type: 'task_plan_history',
      data: { changes: JSON.stringify({ from: '2026-12-14', resume: '2026-12-15' }) },
    };
    await db.upload([resumed]);
    await db.upload([resumed]);
    expect(db.tx.taskPlan.rows[0].outcome).toBe('Succeeded');
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(3);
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
        data: {
          status: 'Completed',
          version: 2,
          result: completionFact('PlanCompletion', recordedAt, 'kr-1', 3),
        },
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
        data: {
          status: 'Completed',
          version: 2,
          result: completionFact('PlanCompletion', recordedAt + 100, 'kr-1', 3),
        },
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
      recordedAt: new Date(recordedAt + 100).toISOString(),
      retractedAt: null,
    });
    expect(db.tx.keyResult.rows[0].currentValue).toBe(3);

    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-2',
        data: { status: 'Pending', version: 3, result: null },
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

  it.each(['device-a-first', 'device-b-first'] as const)(
    'converges occurrence measurement and contribution for concurrent same-version completions (%s)',
    async (order) => {
      const db = singlePlan();
      const devices = [
        {
          value: 5,
          ops: [completed(completionFact('Prompt', recordedAt, 'kr-1', 5)), contributionPut(2, 5)],
        },
        {
          value: 7,
          ops: [
            completed(completionFact('Prompt', recordedAt + 100, 'kr-1', 7)),
            contributionPut(2, 7),
          ],
        },
      ];
      // Both devices completed the same occurrence offline from version 1, so
      // both upload version 2. The first accepted completion owns the causal
      // fact for both the occurrence and its contribution.
      const winner = order === 'device-a-first' ? devices[0] : devices[1];
      for (const device of order === 'device-a-first' ? devices : [...devices].reverse()) {
        await db.upload(device.ops);
      }
      expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Completed', version: 2 });
      const result = JSON.parse(String(db.tx.taskOccurrence.rows[0].result)) as {
        goalSnapshot: { goalMeasurement: { value: number } };
      };
      expect(db.tx.goalRecord.rows).toHaveLength(1);
      expect(result.goalSnapshot.goalMeasurement.value).toBe(winner.value);
      expect(db.tx.goalRecord.rows[0]).toMatchObject({ value: winner.value, sourceVersion: 2 });
      expect(db.tx.keyResult.rows[0].currentValue).toBe(winner.value);
    },
  );

  it.each(['completion-first', 'abandon-first'] as const)(
    'explicit abandonment retracts PlanCompletion whichever uploads first (%s)',
    async (order) => {
      const db = singlePlan();
      Object.assign(db.tx.taskPlan.rows[0], {
        goalProgressMode: 'Fixed',
        goalProgressTrigger: 'PlanCompletion',
        goalRecordValue: 3,
      });
      const completion = completed(completionFact('PlanCompletion', recordedAt, 'kr-1', 3));
      const abandon: CrudOperation = {
        op: 'PATCH',
        type: 'task_plans',
        id: 'plan-1',
        data: {
          status: 'Closed',
          outcome: 'Abandoned',
          abandoned_reason: 'End plan',
          closed_at: '2026-12-13T01:00:00.000Z',
          version: 2,
        },
      };
      for (const op of order === 'completion-first'
        ? [completion, abandon]
        : [abandon, completion]) {
        await db.upload([op]);
      }
      expect(db.tx.taskPlan.rows[0]).toMatchObject({ outcome: 'Abandoned', status: 'Closed' });
      expect(db.tx.goalRecord.rows.filter((row) => row.retractedAt == null)).toEqual([]);
      expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
    },
  );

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
        data: { status: 'Completed', version: 2, result: completionFact('EachCompletion') },
      },
      contributionPut(2),
    ]);
    expect(db.tx.keyResult.rows[0].currentValue).toBe(2);
    await db.upload([
      {
        op: 'PATCH',
        type: 'task_occurrences',
        id: 'occ-1',
        data: { status: 'Pending', version: 3, result: null },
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
        data: { status: 'Completed', version: 2, result: completionFact('EachCompletion') },
      },
      contributionPut(2),
    ]);
    expect(db.tx.taskOccurrence.rows[0]).toMatchObject({ status: 'Pending', version: 3 });
    expect(db.tx.goalRecord.rows).toHaveLength(1);
    expect(db.tx.goalRecord.rows[0].retractedAt).not.toBeNull();
    expect(db.tx.keyResult.rows[0].currentValue).toBe(0);
  });
});
