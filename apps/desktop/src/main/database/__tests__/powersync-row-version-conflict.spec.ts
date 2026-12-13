import { acceptedUpload } from '../../../../test-support/crud-upload-receipt';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { PowerSyncAppSchema, POWERSYNC_VERSION_GUARDED_TABLES } from '@memoflow/powersync-schema';
import { PowerSyncDatabase } from '@powersync/node';
import { Schema } from '@powersync/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopPowerSyncConnector } from '../powersync';
import { GUARDED_TABLES, resolveRowVersionConflict } from '../powersync-row-version-conflict';
import { serializeCrudTransaction } from '../powersync-crud';

vi.mock('../../utils/api-config', () => ({ getApiBaseUrl: () => 'http://test.invalid' }));

const conflict = (overrides: Record<string, unknown> = {}) => ({
  ok: false,
  code: 409,
  error: {
    code: 'CONFLICT',
    context: {
      code: 'row_version_conflict',
      reason: 'stale_version',
      identityId: 'owner',
      table: 'goals',
      rowId: 'goal-1',
      operation: 'PATCH',
      incomingVersion: 2,
      currentVersion: 2,
      ...overrides,
    },
  },
});

function uploadedOps(init: RequestInit): ReturnType<typeof serializeCrudTransaction> {
  const body = JSON.parse(String(init.body)) as {
    transactions: { ops: ReturnType<typeof serializeCrudTransaction> }[];
  };
  return body.transactions.flatMap((transaction) => transaction.ops);
}

// Exercise the actual SQLite triggers shipped by the shared schema.
const schema = new Schema(
  PowerSyncAppSchema.tables.filter(({ name }) =>
    [
      'goals',
      'task_plans',
      'task_occurrences',
      'schedules',
      'routine_profile_memberships',
      'routine_temporary_overrides',
      'routine_definitions',
    ].includes(name),
  ),
);

describe('stale row version resolution with the real Node SDK queue', () => {
  it('accepts exactly the version-guarded tables the API guard enforces', () => {
    // Both surfaces derive their set from the shared schema declaration. A
    // hand-copied pair drifts as soon as a new table gains a version guard.
    expect([...GUARDED_TABLES].sort()).toEqual([...POWERSYNC_VERSION_GUARDED_TABLES].sort());
  });

  let root: string;
  let db: PowerSyncDatabase;
  const open = () =>
    new PowerSyncDatabase({
      schema,
      database: {
        dbFilename: `${root}/powersync.sqlite`,
        openWorker: (file, options) => new Worker(file, { ...options, execArgv: [] }),
      },
    });
  const headOps = async () => serializeCrudTransaction((await db.getNextCrudTransaction())!);
  const seed = async () => {
    // Seeded outside the CRUD queue so the only queued work is the local edit.
    await db.execute(`INSERT INTO ps_data__goals(id, data) VALUES ('goal-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        name: 'Base',
        status: 'Active',
        version: 1,
        updated_at: '2026-11-19T00:00:00.000Z',
      }),
    ]);
    await db.execute(`UPDATE goals SET name = ?, version = 2, updated_at = ? WHERE id = 'goal-1'`, [
      'Local edit',
      '2026-11-19T01:00:00.000Z',
    ]);
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'routine')`,
    );
  };
  const seedGoalRow = async () => {
    await db.execute(`INSERT INTO ps_data__goals(id, data) VALUES ('goal-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        name: 'Base',
        status: 'Active',
        version: 1,
        updated_at: '2026-11-19T00:00:00.000Z',
      }),
    ]);
  };
  const seedTaskPlan = async () => {
    await db.execute(`INSERT INTO ps_data__task_plans(id, data) VALUES ('plan-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        name: 'Base plan',
        version: 1,
        deleted_at: null,
        updated_at: '2026-11-19T00:00:00.000Z',
      }),
    ]);
    await db.execute(`INSERT INTO ps_data__task_occurrences(id, data) VALUES ('occurrence-1', ?)`, [
      JSON.stringify({ identity_id: 'owner', plan_id: 'plan-1', status: 'Pending', version: 1 }),
    ]);
  };
  beforeEach(async () => {
    root = await mkdtemp(`${tmpdir()}/row-version-conflict-`);
    db = open();
    await db.waitForReady();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('drops only the stale row ops, journals the payload and still uploads the rest', async () => {
    await seed();
    const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ops = uploadedOps(init);
        requests.push(ops);
        if (ops.some((op) => op.type === 'goals')) {
          expect(ops.map((op) => op.type).sort()).toEqual(['goals', 'routine_definitions']);
          return Response.json(conflict(), { status: 409 });
        }
        expect(ops.map((op) => op.type)).toEqual(['routine_definitions']);
        expect(await db.getAll('SELECT row_id FROM desktop_sync_row_conflicts')).toEqual([
          { row_id: 'goal-1' },
        ]);
        return acceptedUpload(init);
      }),
    );

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(requests).toHaveLength(2);
    expect(await db.getNextCrudTransaction()).toBeNull();
    const reported = await db.get<{
      table_name: string;
      incoming_version: number;
      current_version: number;
      reason: string;
      payload: string;
    }>(
      'SELECT table_name, incoming_version, current_version, reason, payload FROM desktop_sync_row_conflicts',
    );
    expect(reported).toMatchObject({
      table_name: 'goals',
      incoming_version: 2,
      current_version: 2,
      reason: 'stale_version',
    });
    const payload = JSON.parse(reported.payload) as { ops: { id: string; data: unknown }[] };
    expect(payload.ops).toHaveLength(1);
    expect(payload.ops[0]!.data).toMatchObject({ name: 'Local edit', version: 2 });
  });

  it('keeps the original slot state and revision when SQLite prunes a pending occurrence', async () => {
    await seedTaskPlan();
    await db.execute("DELETE FROM task_occurrences WHERE id = 'occurrence-1'");
    expect(await headOps()).toMatchObject([
      {
        op: 'DELETE',
        type: 'task_occurrences',
        old: { identity_id: 'owner', version: 1, status: 'Pending' },
      },
    ]);
  });

  it('tracks the deleted schedule revision and journals only its rejected transaction', async () => {
    await db.execute(
      `INSERT INTO schedules(id, identity_id, title, version) VALUES ('calendar', 'owner', 'Base', 1)`,
    );
    await (await db.getNextCrudTransaction())!.complete();
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('sibling', 'owner', 'Sibling')`,
      );
      await tx.execute(
        `DELETE FROM schedules WHERE id = 'calendar' AND identity_id = 'owner' AND version = 1`,
      );
    });
    const ops = await headOps();
    expect(ops[1]).toMatchObject({
      op: 'DELETE',
      type: 'schedules',
      id: 'calendar',
      old: { identity_id: 'owner', version: 1 },
    });
    await db.execute(
      `INSERT INTO schedules(id, identity_id, title, version) VALUES ('calendar', 'owner', 'Later', 1)`,
    );
    const proof = {
      table: 'schedules',
      rowId: 'calendar',
      operation: 'DELETE',
      incomingVersion: 1,
      currentVersion: 2,
    };
    for (const mismatch of [
      { identityId: 'another' },
      { incomingVersion: 2 },
      { operation: 'PATCH' },
    ]) {
      expect(
        await resolveRowVersionConflict(db, ops, conflict({ ...proof, ...mismatch })),
      ).toBeNull();
    }
    expect(await resolveRowVersionConflict(db, ops, conflict(proof))).toMatchObject(proof);
    const journal = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_sync_row_conflicts',
    );
    expect(JSON.parse(journal.payload)).toMatchObject({
      ops: [{ id: 'sibling' }, { op: 'DELETE', old: { version: 1 } }],
    });
    expect(await headOps()).toMatchObject([{ op: 'PUT', data: { title: 'Later' } }]);
  });

  it.each([
    {
      table: 'routine_profile_memberships',
      keys: { profile_id: 'work', routine_id: 'r' },
      columns: 'profile_id, routine_id, enabled',
      values: "'work','r',1",
      change: 'enabled=0',
    },
    {
      table: 'routine_temporary_overrides',
      keys: { routine_id: 'r' },
      columns: 'routine_id, override_json',
      values: "'r','{}'",
      change: "override_json='null'",
    },
  ])(
    'tracks the business key and base revision on $table changes',
    async ({ table, keys, columns, values, change }) => {
      await db.execute(
        `INSERT INTO ${table}(id,identity_id,version,${columns}) VALUES ('row','owner',1,${values})`,
      );
      await (await db.getNextCrudTransaction())!.complete();
      await db.execute(`UPDATE ${table} SET ${change}, version=2 WHERE id='row'`);
      const ops = await headOps();
      expect(ops).toMatchObject([
        { op: 'PATCH', data: { version: 2 }, old: { ...keys, identity_id: 'owner', version: 1 } },
      ]);
      const proof = { table, rowId: 'row', currentVersion: 3 };
      expect(await resolveRowVersionConflict(db, ops, conflict(proof))).toMatchObject(proof);
      await db.execute(`DELETE FROM ${table} WHERE id='row'`);
      const deletes = await headOps();
      expect(deletes).toMatchObject([{ op: 'DELETE', old: { ...keys, version: 2 } }]);
      expect(
        await resolveRowVersionConflict(db, deletes, conflict({ ...proof, operation: 'DELETE' })),
      ).toMatchObject({ ...proof, operation: 'DELETE' });
      expect(await db.getNextCrudTransaction()).toBeNull();
    },
  );
  it('recovers a conflict on a schedule guarded after the old goals/task_plans list', async () => {
    await db.execute(`INSERT INTO ps_data__schedules(id, data) VALUES ('schedule-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        title: 'Base',
        version: 1,
        updated_at: '2026-11-19T00:00:00.000Z',
      }),
    ]);
    await db.execute(
      `UPDATE schedules SET title = ?, version = 2, updated_at = ? WHERE id = 'schedule-1'`,
      ['Local title', '2026-11-19T01:00:00.000Z'],
    );
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'routine')`,
    );

    const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ops = uploadedOps(init);
        requests.push(ops);
        if (ops.some((op) => op.type === 'schedules')) {
          expect(ops.map((op) => op.type).sort()).toEqual(['routine_definitions', 'schedules']);
          return Response.json(
            conflict({
              table: 'schedules',
              rowId: 'schedule-1',
              incomingVersion: 2,
              currentVersion: 2,
            }),
            { status: 409 },
          );
        }
        return acceptedUpload(init);
      }),
    );

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.map((op) => op.type)).toEqual(['routine_definitions']);
    expect(await db.getNextCrudTransaction()).toBeNull();
    const reported = await db.get<{ table_name: string; reason: string }>(
      'SELECT table_name, reason FROM desktop_sync_row_conflicts',
    );
    expect(reported).toMatchObject({ table_name: 'schedules', reason: 'stale_version' });
  });

  it.each(['stale_version', 'row_missing'])(
    'quarantines only the rejected occurrence, retaining sibling facts and later edits (%s)',
    async (reason) => {
      await seedTaskPlan();
      await db.writeTransaction(async (tx) => {
        await tx.execute(
          "UPDATE task_occurrences SET status='Completed', version=2 WHERE id='occurrence-1'",
        );
        await tx.execute(
          "INSERT INTO task_occurrences(id,identity_id,plan_id,status,version) VALUES ('occurrence-2','owner','plan-1','Completed',2)",
        );
        await tx.execute(
          "UPDATE task_plans SET name='Independent edit', version=2 WHERE id='plan-1'",
        );
      });
      await db.execute(
        "UPDATE task_occurrences SET status='Pending', version=3 WHERE id='occurrence-1'",
      );
      const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init: RequestInit) => {
          const ops = uploadedOps(init);
          requests.push(ops);
          if (requests.length === 1)
            return Response.json(
              conflict({
                table: 'task_occurrences',
                rowId: 'occurrence-1',
                reason,
                currentVersion: reason === 'row_missing' ? null : 2,
              }),
              { status: 409 },
            );
          return acceptedUpload(init);
        }),
      );
      await new DesktopPowerSyncConnector(
        { getAccessToken: async () => 'test' },
        new AbortController().signal,
      ).uploadData(db);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.map((op) => op.id)).toEqual(['occurrence-2', 'plan-1', 'occurrence-1']);
      expect(requests[1]?.[2]?.data).toMatchObject({ version: 3 });
      expect(await db.getNextCrudTransaction()).toBeNull();
      const reported = await db.get<{ payload: string }>(
        'SELECT payload FROM desktop_sync_row_conflicts',
      );
      expect(JSON.parse(reported.payload).ops).toMatchObject([
        { id: 'occurrence-1', data: { version: 2 } },
      ]);
    },
  );

  it('converges the whole conflicted transaction so its instance deletes never upload', async () => {
    await seedTaskPlan();
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE task_plans SET name = ?, version = 2, updated_at = ? WHERE id = 'plan-1'`,
        ['Local edit', '2026-11-19T01:00:00.000Z'],
      );
      await tx.execute(`DELETE FROM task_occurrences WHERE plan_id = 'plan-1'`);
    });
    // A later local transaction must still upload after the rejected one is gone.
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'routine')`,
    );

    const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ops = uploadedOps(init);
        requests.push(ops);
        if (ops.some((op) => op.type === 'task_plans')) {
          expect(ops.map((op) => op.type)).toEqual([
            'task_plans',
            'task_occurrences',
            'routine_definitions',
          ]);
          return Response.json(
            conflict({
              table: 'task_plans',
              rowId: 'plan-1',
              incomingVersion: 2,
              currentVersion: 2,
            }),
            { status: 409 },
          );
        }
        return acceptedUpload(init);
      }),
    );

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.map((op) => op.type)).toEqual(['routine_definitions']);
    expect(await db.getNextCrudTransaction()).toBeNull();
    const reported = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_sync_row_conflicts',
    );
    const payload = JSON.parse(reported.payload) as { ops: { type: string }[] };
    expect(payload.ops.map((op) => op.type)).toEqual(['task_plans', 'task_occurrences']);
  });

  it('converges only revisions the server already committed and keeps the newer local edit', async () => {
    await seedGoalRow();
    await db.execute(`UPDATE goals SET name = 'v2', version = 2 WHERE id = 'goal-1'`);
    await db.execute(`UPDATE goals SET name = 'v3', version = 3 WHERE id = 'goal-1'`);
    await db.execute(`UPDATE goals SET name = 'v4', version = 4 WHERE id = 'goal-1'`);

    const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ops = uploadedOps(init);
        requests.push(ops);
        if (requests.length === 1) {
          expect(ops.map((op) => (op.data as { version: number }).version)).toEqual([2, 3, 4]);
          // v2 and v3 reached the server in a response whose 2xx was lost.
          return Response.json(conflict({ incomingVersion: 2, currentVersion: 3 }), {
            status: 409,
          });
        }
        return acceptedUpload(init);
      }),
    );

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.map((op) => (op.data as { version: number }).version)).toEqual([4]);
    expect(await db.getNextCrudTransaction()).toBeNull();
    expect(
      await db.get<{ data: string }>(`SELECT data FROM ps_data__goals WHERE id = 'goal-1'`),
    ).toMatchObject({ data: expect.stringContaining('"version":4') });
    const reported = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_sync_row_conflicts',
    );
    const payload = JSON.parse(reported.payload) as { ops: { data: { version: number } }[] };
    expect(payload.ops.map((op) => op.data.version)).toEqual([2, 3]);
  });

  it('converges a permanent-delete conflict after the local row is gone and keeps later work', async () => {
    await seedTaskPlan();
    await db.writeTransaction(async (tx) => {
      await tx.execute(`UPDATE task_plans SET deleted_at = ?, updated_at = ? WHERE id = 'plan-1'`, [
        '2026-11-19T02:00:00.000Z',
        '2026-11-19T02:00:00.000Z',
      ]);
      await tx.execute(`DELETE FROM task_occurrences WHERE plan_id = 'plan-1'`);
      await tx.execute(`DELETE FROM task_plans WHERE id = 'plan-1'`);
    });
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'routine')`,
    );

    const requests: ReturnType<typeof serializeCrudTransaction>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ops = uploadedOps(init);
        requests.push(ops);
        if (ops.some((op) => op.type === 'task_plans')) {
          return Response.json(
            conflict({
              table: 'task_plans',
              rowId: 'plan-1',
              operation: 'PATCH',
              incomingVersion: null,
              currentVersion: null,
              reason: 'row_missing',
            }),
            { status: 409 },
          );
        }
        return acceptedUpload(init);
      }),
    );

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.map((op) => op.type)).toEqual(['routine_definitions']);
    expect(await db.getNextCrudTransaction()).toBeNull();
    const reported = await db.get<{ payload: string; reason: string }>(
      'SELECT payload, reason FROM desktop_sync_row_conflicts',
    );
    expect(reported.reason).toBe('row_missing');
    const payload = JSON.parse(reported.payload) as {
      ops: { type: string; op: string }[];
    };
    expect(payload.ops.map((op) => `${op.op}:${op.type}`)).toEqual([
      'PATCH:task_plans',
      'DELETE:task_occurrences',
      'DELETE:task_plans',
    ]);
  });

  it('converges only the conflicted revision and keeps a newer local revision queued', async () => {
    await seed();
    await db.execute(`UPDATE goals SET name = ?, version = 3 WHERE id = 'goal-1'`, ['Second edit']);
    const ops = await headOps();
    expect(await resolveRowVersionConflict(db, ops, conflict())).toMatchObject({
      table: 'goals',
      rowId: 'goal-1',
    });
    const queuedGoals = await db.getAll<{ data: string }>(
      `SELECT data FROM ps_crud WHERE json_extract(data, '$.type') = 'goals' ORDER BY id`,
    );
    expect(
      queuedGoals.map((row) => (JSON.parse(row.data) as { data: { version: number } }).data),
    ).toMatchObject([{ version: 3 }]);
    expect(await db.getAll('SELECT id FROM ps_crud')).toHaveLength(2);
    const reported = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_sync_row_conflicts',
    );
    const payload = JSON.parse(reported.payload) as { ops: { data: { version: number } }[] };
    expect(payload.ops.map((op) => op.data.version)).toEqual([2]);
  });

  it.each([
    { identityId: 'foreign' },
    { rowId: 'goal-2' },
    { incomingVersion: 3 },
    { table: 'task_plans' },
    { reason: 'not_a_reason' },
    { operation: 'DELETE' },
  ])('keeps the queue untouched when the conflict proof fails: %j', async (overrides) => {
    await seed();
    const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    expect(await resolveRowVersionConflict(db, await headOps(), conflict(overrides))).toBeNull();
    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
    expect(
      await db.getAll(`SELECT name FROM sqlite_master WHERE name = 'desktop_sync_row_conflicts'`),
    ).toEqual([]);
  });

  it('leaves an unrecognised 409 queued for the connector to retain and retry', async () => {
    await seed();
    const before = await db.getAll('SELECT id FROM ps_crud ORDER BY id');
    expect(
      await resolveRowVersionConflict(db, await headOps(), {
        ok: false,
        code: 409,
        error: { code: 'CONFLICT' },
      }),
    ).toBeNull();
    expect(await db.getAll('SELECT id FROM ps_crud ORDER BY id')).toEqual(before);
  });
});
