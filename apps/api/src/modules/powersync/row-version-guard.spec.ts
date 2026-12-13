import { POWERSYNC_VERSION_GUARDED_TABLES } from '@memoflow/powersync-schema';
import { describe, expect, it } from 'vitest';
import type { CrudOperation } from './crud-executor.js';
import { executeCrudBatch } from './crud-executor.js';
import {
  PowerSyncRowVersionConflictError,
  ROW_VERSION_GUARDED_TABLES,
  executeRowVersionGuardedCrudOperation,
} from './row-version-guard.js';

const IDENTITY = 'owner-identity';

interface Row extends Record<string, unknown> {
  id: string;
  identityId: string;
  version?: number;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected !== null && typeof expected === 'object' && 'lt' in expected) {
      return typeof row[key] === 'number' && (row[key] as number) < (expected as { lt: number }).lt;
    }
    return row[key] === expected;
  });
}

interface StoreOptions {
  /**
   * Model Prisma's generic last-write-wins write entry points so a test can
   * observe an unguarded overwrite. Off by default: generic writes then throw,
   * proving the last-write-wins path is never reached for guarded tables.
   */
  functionalGenericWrites?: boolean;
}

/**
 * Minimal in-memory Prisma stand-in with the compare-and-swap semantics the
 * guard depends on.
 */
function createStore(initial: Row[], options: StoreOptions = {}) {
  const rows = new Map<string, Row>(initial.map((row) => [row.id, { ...row }]));
  const genericWrites = { upsert: 0, update: 0 };
  const delegate = {
    async createMany(args: { data: Record<string, unknown>; skipDuplicates: true }) {
      const id = String(args.data.id);
      if (rows.has(id)) return { count: 0 };
      rows.set(id, { ...(args.data as Row) });
      return { count: 1 };
    },
    async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
      let count = 0;
      for (const row of rows.values()) {
        if (!matches(row, args.where)) continue;
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    },
    async findFirst(args: { where: Record<string, unknown> }) {
      for (const row of rows.values()) if (matches(row, args.where)) return { ...row };
      return null;
    },
    async upsert(args: {
      where: { id: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) {
      genericWrites.upsert += 1;
      if (!options.functionalGenericWrites) {
        throw new Error('generic upsert must not run for version-guarded tables');
      }
      const id = String(args.where.id);
      const existing = rows.get(id);
      if (existing) Object.assign(existing, args.update);
      else rows.set(id, { ...(args.create as Row) });
    },
    async update(args: { where: { id: string }; data: Record<string, unknown> }) {
      genericWrites.update += 1;
      if (!options.functionalGenericWrites) {
        throw new Error('generic update must not run for version-guarded tables');
      }
      const existing = rows.get(String(args.where.id));
      if (existing) Object.assign(existing, args.data);
    },
    async deleteMany({ where }: { where: Record<string, unknown> }) {
      let count = 0;
      for (const [id, row] of rows)
        if (matches(row, where)) {
          rows.delete(id);
          count++;
        }
      return { count };
    },
  };
  return { rows, delegate, genericWrites };
}

function createDatabase(goals: Row[], taskPlans: Row[] = [], taskOccurrences: Row[] = []) {
  const goal = createStore(goals);
  const taskPlan = createStore(taskPlans);
  // Occurrences model generic writes so an unguarded upload visibly overwrites
  // the stored execution fact; the guarded path must leave genericWrites at 0.
  const taskOccurrence = createStore(taskOccurrences, { functionalGenericWrites: true });
  const tx = {
    goal: goal.delegate,
    taskPlan: taskPlan.delegate,
    taskOccurrence: taskOccurrence.delegate,
  };
  const db = {
    $transaction: async <T>(callback: (client: typeof tx) => Promise<T>) => callback(tx),
  };
  return { db, goal, taskPlan, taskOccurrence };
}

const patch = (data: Record<string, unknown>, id = 'goal-1'): CrudOperation => ({
  op: 'PATCH',
  type: 'goals',
  id,
  data,
});

const put = (data: Record<string, unknown>, id = 'goal-1'): CrudOperation => ({
  op: 'PUT',
  type: 'goals',
  id,
  data,
});

describe('row version guard', () => {
  it('derives its guarded set from the shared schema declaration', () => {
    // The Desktop 409 recovery derives the same set. A hard-coded list on
    // either side silently rejects a legitimate conflict for a new table.
    expect([...ROW_VERSION_GUARDED_TABLES].sort()).toEqual(
      [...POWERSYNC_VERSION_GUARDED_TABLES].sort(),
    );
  });

  it('round-trips Task schedule JSON through create, patch and upload replay', async () => {
    const { db, taskPlan } = createDatabase([]);
    const schedule = {
      kind: 'OneTime',
      date: '2026-12-07',
      timing: { kind: 'AllDay' },
    };
    const upload = (op: 'PUT' | 'PATCH', version: number, date: string) =>
      executeCrudBatch(db as never, IDENTITY, [
        {
          ops: [
            {
              op,
              type: 'task_plans',
              id: 'plan-1',
              data: {
                version,
                schedule: JSON.stringify({ ...schedule, date }),
                reminder_config: '{"relativeMinutes":10}',
                checklist: '[]',
              },
            },
          ],
        },
      ]);
    await upload('PUT', 1, schedule.date);
    expect(taskPlan.rows.get('plan-1')?.schedule).toEqual(schedule);
    await upload('PUT', 1, schedule.date);
    await upload('PATCH', 2, '2026-12-08');
    await upload('PATCH', 2, '2026-12-08');
    // PowerSync sends the Postgres JSON column back as JSON text to SQLite.
    const downloaded = JSON.stringify(taskPlan.rows.get('plan-1')?.schedule);
    expect(JSON.parse(downloaded)).toEqual({ ...schedule, date: '2026-12-08' });
    expect(taskPlan.rows.get('plan-1')).toMatchObject({
      version: 2,
      reminderConfig: '{"relativeMinutes":10}',
      checklist: '[]',
    });
  });

  it('applies an upload that advances the stored revision', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Base', version: 1 },
    ]);
    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [patch({ name: 'Local edit', version: 2 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({
      name: 'Local edit',
      version: 2,
      identityId: IDENTITY,
    });
  });

  it('field-level LWW by server acceptance order for concurrent Goal edits (ADR-128)', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Cloud edit', version: 2 },
    ]);
    // Same based-on version: the later-accepted upload wins the field,
    // silently, with no conflict rejection discarding the batch.
    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [patch({ name: 'Offline edit', version: 2 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Offline edit', version: 2 });
  });

  it('keeps the stored revision when a stale Goal edit lands late (ADR-128)', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Cloud edit', version: 4 },
    ]);
    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [patch({ name: 'Offline edit', version: 2 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Offline edit', version: 4 });
  });

  it('accepts a replayed upload whose columns are already stored', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Local edit', version: 2 },
    ]);
    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [patch({ name: 'Local edit', version: 2 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Local edit', version: 2 });
  });

  it('keeps unversioned auxiliary column writes single-column', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Base', status: 'Active', version: 2 },
    ]);
    await executeCrudBatch(db as never, IDENTITY, [{ ops: [patch({ status: 'Completed' })] }]);
    expect(goal.rows.get('goal-1')).toMatchObject({
      status: 'Completed',
      name: 'Base',
      version: 2,
    });
  });

  it('rejects a patch for a row the server no longer has', async () => {
    const { db } = createDatabase([]);
    await expect(
      executeCrudBatch(db as never, IDENTITY, [
        { ops: [patch({ name: 'Local edit', version: 2 })] },
      ]),
    ).rejects.toMatchObject({ reason: 'row_missing', currentVersion: null });
  });

  it('creates once; a repeated create merges field-level LWW (ADR-128)', async () => {
    const { db, goal } = createDatabase([]);
    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [put({ name: 'Created locally', version: 1 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Created locally', version: 1 });

    await executeCrudBatch(db as never, IDENTITY, [
      { ops: [put({ name: 'Different content', version: 1 })] },
    ]);
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Different content', version: 1 });
  });

  it('requires a version on task plan creates', async () => {
    const { db } = createDatabase([]);
    await expect(
      executeCrudBatch(db as never, IDENTITY, [
        { ops: [{ op: 'PUT', type: 'task_plans', id: 'plan-1', data: { name: 'Plan' } }] },
      ]),
    ).rejects.toThrow(/Invalid task_plans row version/);
  });

  it('rejects an invalid version value instead of writing it', async () => {
    const { db } = createDatabase([
      { id: 'goal-1', identityId: IDENTITY, name: 'Base', version: 1 },
    ]);
    await expect(
      executeCrudBatch(db as never, IDENTITY, [
        { ops: [patch({ name: 'Local edit', version: '2' })] },
      ]),
    ).rejects.toThrow(/Invalid goals row version/);
  });

  it('deletes only the exact authenticated schedule revision and reports a stale or missing row', async () => {
    const schedule = createStore([
      { id: 'cal', identityId: IDENTITY, version: 2, title: 'Updated' },
    ]);
    const db = {
      $transaction: async <T>(work: (tx: { schedule: typeof schedule.delegate }) => Promise<T>) =>
        work({ schedule: schedule.delegate }),
    };
    const remove = (version: number, owner = IDENTITY) =>
      executeCrudBatch(db as never, owner, [
        { ops: [{ op: 'DELETE', type: 'schedules', id: 'cal', old: { version } }] },
      ]);
    await expect(remove(1)).rejects.toMatchObject({
      code: 'row_version_conflict',
      operation: 'DELETE',
      incomingVersion: 1,
      currentVersion: 2,
      reason: 'stale_version',
    });
    await expect(remove(2, 'another')).rejects.toMatchObject({
      reason: 'row_missing',
      currentVersion: null,
    });
    expect(schedule.rows.get('cal')).toMatchObject({ title: 'Updated', version: 2 });
    await remove(2);
    expect(schedule.rows.has('cal')).toBe(false);
    await expect(remove(2)).rejects.toMatchObject({ reason: 'row_missing' });
  });

  it('quarantines an incomplete DELETE instead of retrying it or deleting by id', async () => {
    const { db, goal } = createDatabase([{ id: 'g', identityId: IDENTITY, version: 1 }]);
    await expect(
      executeCrudBatch(db as never, IDENTITY, [
        { ops: [{ op: 'DELETE', type: 'goals', id: 'g' }] },
      ]),
    ).rejects.toMatchObject({
      code: 'sync_transaction_rejected',
      operation: { op: 'DELETE', id: 'g' },
    });
    expect(goal.rows.has('g')).toBe(true);
  });
  it('rejects unversioned deletes on guarded tables instead of bypassing the guard', async () => {
    await expect(
      executeRowVersionGuardedCrudOperation({ goal: createStore([]).delegate }, IDENTITY, {
        op: 'DELETE',
        type: 'goals',
        id: 'goal-1',
      }),
    ).rejects.toThrow(/Invalid goals row version/);
  });

  it('scopes the compare-and-swap to the uploading identity', async () => {
    const { db, goal } = createDatabase([
      { id: 'goal-1', identityId: 'other-identity', name: 'Foreign', version: 1 },
    ]);
    await expect(
      executeCrudBatch(db as never, IDENTITY, [
        { ops: [patch({ name: 'Local edit', version: 2 })] },
      ]),
    ).rejects.toMatchObject({ reason: 'row_missing' });
    expect(goal.rows.get('goal-1')).toMatchObject({ name: 'Foreign', version: 1 });
  });

  describe('TaskOccurrence generation merge', () => {
    const occurrenceUpload = (
      id: string,
      overrides: Record<string, unknown> = {},
    ): CrudOperation => ({
      op: 'PUT',
      type: 'task_occurrences',
      id,
      data: {
        plan_id: 'plan-1',
        occurrence_key: 'plan-1:2026-12-05',
        schedule_date: '2026-12-05',
        schedule_timing: '{"kind":"AllDay"}',
        importance_snapshot: 'Moderate',
        status: 'Pending',
        result: null,
        checklist_state: '[]',
        version: 1,
        ...overrides,
      },
    });

    it.each([true, false])(
      'OneTime schedule-only PATCH never consumes a concurrent completion (move first: %s)',
      async (moveFirst) => {
        const { db, taskOccurrence } = createDatabase(
          [],
          [],
          [
            {
              id: 'occ-1',
              identityId: IDENTITY,
              planId: 'plan-1',
              occurrenceKey: 'plan-1:once',
              version: 1,
              scheduleDate: '2026-12-05',
              status: 'Pending',
              deletedAt: null,
            },
          ],
        );
        const move: CrudOperation = {
          id: 'occ-1',
          type: 'task_occurrences',
          op: 'PATCH',
          data: { schedule_date: '2026-12-06' },
          old: { identity_id: IDENTITY, version: 1, status: 'Pending' },
        };
        const completion: CrudOperation = {
          id: 'occ-1',
          type: 'task_occurrences',
          op: 'PATCH',
          data: {
            status: 'Completed',
            result: '{"kind":"Completed"}',
            version: 2,
          },
        };
        await executeCrudBatch(db as never, IDENTITY, [{ ops: [moveFirst ? move : completion] }]);
        if (moveFirst)
          expect(taskOccurrence.rows.get('occ-1')).toMatchObject({
            version: 1,
            scheduleDate: '2026-12-06',
            status: 'Pending',
          });
        await executeCrudBatch(db as never, IDENTITY, [{ ops: [moveFirst ? completion : move] }]);
        expect(taskOccurrence.rows.get('occ-1')).toMatchObject({
          status: 'Completed',
          result: '{"kind":"Completed"}',
          version: 2,
          deletedAt: null,
        });
      },
    );

    it('keeps a cloud-completed occurrence when an offline Pending generation PUT arrives with the same id', async () => {
      const { db, taskOccurrence } = createDatabase(
        [],
        [],
        [
          {
            id: 'occ-1',
            identityId: IDENTITY,
            planId: 'plan-1',
            occurrenceKey: 'plan-1:2026-12-05',
            scheduleDate: '2026-12-05',
            scheduleTiming: '{"kind":"AllDay"}',
            importanceSnapshot: 'Moderate',
            status: 'Completed',
            result: '{"kind":"Completed"}',
            checklistState: '[]',
            version: 2,
          },
        ],
      );

      await executeCrudBatch(db as never, IDENTITY, [{ ops: [occurrenceUpload('occ-1')] }]);

      expect(taskOccurrence.rows.get('occ-1')).toMatchObject({
        status: 'Completed',
        result: '{"kind":"Completed"}',
        version: 2,
      });
      expect(taskOccurrence.genericWrites).toEqual({ upsert: 0, update: 0 });
    });

    it('does not let an offline Pending generation PUT overwrite an existing occurrence through the natural-key path', async () => {
      const { db, taskOccurrence } = createDatabase(
        [],
        [],
        [
          {
            id: 'server-occ',
            identityId: IDENTITY,
            planId: 'plan-1',
            occurrenceKey: 'plan-1:2026-12-05',
            scheduleDate: '2026-12-05',
            scheduleTiming: '{"kind":"AllDay"}',
            importanceSnapshot: 'Moderate',
            status: 'Completed',
            result: '{"kind":"Completed"}',
            checklistState: '[]',
            version: 2,
          },
        ],
      );

      // A different local id for the same natural key must converge onto the
      // existing instance without inserting a duplicate or overwriting it.
      await executeCrudBatch(db as never, IDENTITY, [{ ops: [occurrenceUpload('local-occ')] }]);

      expect(taskOccurrence.rows.get('server-occ')).toMatchObject({
        status: 'Completed',
        result: '{"kind":"Completed"}',
        version: 2,
      });
      expect(taskOccurrence.rows.has('local-occ')).toBe(false);
      expect(taskOccurrence.genericWrites).toEqual({ upsert: 0, update: 0 });
    });

    it('uploads a real user execution state change as a versioned write', async () => {
      const { db, taskOccurrence } = createDatabase(
        [],
        [],
        [
          {
            id: 'occ-1',
            identityId: IDENTITY,
            planId: 'plan-1',
            occurrenceKey: 'plan-1:2026-12-05',
            scheduleDate: '2026-12-05',
            scheduleTiming: '{"kind":"AllDay"}',
            importanceSnapshot: 'Moderate',
            status: 'Pending',
            result: null,
            checklistState: '[]',
            version: 1,
          },
        ],
      );

      await executeCrudBatch(db as never, IDENTITY, [
        {
          ops: [
            occurrenceUpload('occ-1', {
              status: 'Completed',
              result: '{"kind":"Completed"}',
              version: 2,
            }),
          ],
        },
      ]);

      expect(taskOccurrence.rows.get('occ-1')).toMatchObject({
        status: 'Completed',
        result: '{"kind":"Completed"}',
        version: 2,
      });
      expect(taskOccurrence.genericWrites).toEqual({ upsert: 0, update: 0 });
    });
  });

  it('guards stale uploads on every versioned table, not only goals/task_plans (audit 05)', async () => {
    const schedule = createStore([
      { id: 'sched-1', identityId: IDENTITY, title: 'new', version: 3 },
    ]);
    const tx = { schedule: schedule.delegate };
    await expect(
      executeRowVersionGuardedCrudOperation(tx, IDENTITY, {
        op: 'PATCH',
        type: 'schedules',
        id: 'sched-1',
        data: { title: 'stale', version: 2 },
      }),
    ).rejects.toBeInstanceOf(PowerSyncRowVersionConflictError);
    expect(schedule.rows.get('sched-1')).toMatchObject({ title: 'new', version: 3 });
    await executeRowVersionGuardedCrudOperation(tx, IDENTITY, {
      op: 'PATCH',
      type: 'schedules',
      id: 'sched-1',
      data: { title: 'newer', version: 4 },
    });
    expect(schedule.rows.get('sched-1')).toMatchObject({ title: 'newer', version: 4 });
  });

  it('late scheduler initialization PUT never resets an executed invocation (audit 05)', async () => {
    const invocation = createStore([
      {
        id: 'inv-1',
        identityId: IDENTITY,
        ownerType: 'task',
        ownerId: 'plan-1',
        schedulingKey: 'reminder:1',
        status: 'succeeded',
        attemptCount: 1,
      },
    ]);
    const tx = { scheduledInvocation: invocation.delegate };
    // Same id, initialization payload.
    await executeRowVersionGuardedCrudOperation(tx, IDENTITY, {
      op: 'PUT',
      type: 'scheduled_invocations',
      id: 'inv-1',
      data: {
        ownerType: 'task',
        ownerId: 'plan-1',
        schedulingKey: 'reminder:1',
        status: 'pending',
        attemptCount: 0,
      },
    });
    // Independently generated id owning the same natural key.
    await executeRowVersionGuardedCrudOperation(tx, IDENTITY, {
      op: 'PUT',
      type: 'scheduled_invocations',
      id: 'inv-2',
      data: {
        ownerType: 'task',
        ownerId: 'plan-1',
        schedulingKey: 'reminder:1',
        status: 'pending',
        attemptCount: 0,
      },
    });
    expect(invocation.rows.size).toBe(1);
    expect(invocation.rows.get('inv-1')).toMatchObject({ status: 'succeeded', attemptCount: 1 });
  });
  it.each(['succeeded', 'skipped', 'failed', 'dead_letter'])(
    'preserves an executed %s invocation across delayed reconcile, retirement and deletion',
    async (status) => {
      const row = {
        id: 'work',
        identityId: IDENTITY,
        status,
        attemptCount: 1,
        fencingToken: 1,
        claimToken: null,
        claimExpiresAt: null,
        runAt: new Date('2026-11-01T00:00:00.000Z'),
        sourceRevision: 1,
      };
      const { delegate, rows } = createStore([row]);
      const db = {
        $transaction: async <T>(
          run: (tx: { scheduledInvocation: typeof delegate }) => Promise<T>,
        ) => run({ scheduledInvocation: delegate }),
      };
      const invocation = { type: 'scheduled_invocations', id: 'work' };
      const old = {
        status: 'pending',
        attempt_count: 0,
        fencing_token: 0,
        run_at: row.runAt.toISOString(),
        source_revision: '1',
      };
      await executeCrudBatch(db, IDENTITY, [
        {
          ops: [
            { ...invocation, op: 'PATCH', old, data: { status: 'superseded', fencing_token: 1 } },
            { ...invocation, op: 'PATCH', old, data: { source_revision: '2' } },
            {
              ...invocation,
              op: 'PATCH',
              old: { ...old, status, attempt_count: 1, fencing_token: 1 },
              data: { status: 'pending' },
            },
            { ...invocation, op: 'DELETE', old },
          ],
        },
      ]);
      expect(rows.get(row.id)).toEqual(row);
    },
  );

  it('matches the actual revision and lease, permits re-arm, and fences a racing worker', async () => {
    const row = {
      id: 'work',
      identityId: IDENTITY,
      status: 'pending',
      attemptCount: 0,
      fencingToken: 0,
      claimToken: null,
      claimExpiresAt: null,
      runAt: new Date('2026-11-01T00:00:00.000Z'),
      sourceRevision: 1,
      tags: [],
    };
    const { delegate, rows } = createStore([row]);
    const original = {
      status: 'pending',
      attempt_count: 0,
      fencing_token: 0,
      run_at: row.runAt.toISOString(),
      source_revision: '1',
    };
    const patch = (old: Record<string, unknown>, data: Record<string, unknown>) =>
      executeRowVersionGuardedCrudOperation({ scheduledInvocation: delegate }, IDENTITY, {
        type: 'scheduled_invocations',
        id: 'work',
        op: 'PATCH',
        old,
        data,
      });
    const retire = { status: 'superseded', fencing_token: 1 };
    await patch({ ...original, source_revision: '0' }, retire);
    await patch(original, { ...retire, fencing_token: 2 });
    await patch(original, { status: 'running', claim_token: 'unowned', fencing_token: 1 });
    expect(rows.get(row.id)).toEqual(row);
    await patch(original, retire);
    await patch({ ...original, ...retire }, { status: 'pending' });
    await patch(original, retire);
    expect(rows.get(row.id)).toMatchObject({ status: 'pending', fencingToken: 1, attemptCount: 0 });
    await patch({ ...original, fencing_token: 1 }, { source_revision: '2' });
    expect(rows.get(row.id)).toMatchObject({ sourceRevision: '2' });
    const update = delegate.updateMany;
    const lease = {
      status: 'running',
      claimToken: 'worker',
      attemptCount: 1,
      fencingToken: 2,
      claimExpiresAt: new Date('2026-11-01T00:02:00.000Z'),
    };
    delegate.updateMany = async (args) => {
      Object.assign(rows.get(row.id)!, lease);
      return update(args);
    };
    await patch(
      { ...original, source_revision: '2', fencing_token: 1 },
      { status: 'superseded', fencing_token: 2 },
    );
    expect(rows.get(row.id)).toMatchObject(lease);
    delegate.updateMany = update;
    const running = {
      ...original,
      source_revision: '2',
      status: 'running',
      attempt_count: 1,
      fencing_token: 2,
      claim_token: 'worker',
      claim_expires_at: lease.claimExpiresAt.toISOString(),
    };
    const replace = {
      status: 'pending',
      fencing_token: 3,
      source_revision: '3',
      claim_token: null,
      claim_expires_at: null,
    };
    await patch({ ...running, claim_token: 'different' }, replace);
    expect(rows.get(row.id)).toMatchObject(lease);
    await patch(running, replace);
    expect(rows.get(row.id)).toMatchObject({
      status: 'pending',
      claimToken: null,
      fencingToken: 3,
      attemptCount: 1,
      sourceRevision: '3',
    });
  });
});
