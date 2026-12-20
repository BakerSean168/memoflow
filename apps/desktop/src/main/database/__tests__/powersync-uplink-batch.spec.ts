import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { recoverLabelCanonicalId } from '../powersync-label-recovery';
import { acceptedUpload } from '../../../../test-support/crud-upload-receipt';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { PowerSyncDatabase } from '@powersync/node';
import { Schema, Table, column } from '@powersync/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopPowerSyncConnector } from '../powersync';
import {
  collectCrudUploadBatch,
  countPendingSyncChanges,
  UPLOAD_BATCH_MAX_OPS,
} from '../powersync-crud';

const sdk = vi.hoisted(() => ({ logs: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../utils/api-config', () => ({ getApiBaseUrl: () => 'http://test.invalid' }));
vi.mock('@memoflow/utils/logger', () => ({ createLogger: () => sdk.logs }));

const fixture = new Schema({
  goals: new Table({
    identity_id: column.text,
    name: column.text,
    status: column.text,
    version: column.integer,
    updated_at: column.text,
  }),
  task_plans: new Table({ identity_id: column.text, title: column.text }),
  routine_definitions: new Table({ identity_id: column.text, name: column.text }),
});

const schema = new Schema([
  ...fixture.tables,
  ...PowerSyncAppSchema.tables.filter(({ name }) =>
    ['labels', 'goal_labels', 'task_labels'].includes(name),
  ),
]);

type UploadBody = { transactions: { transactionId: string; ops: Record<string, unknown>[] }[] };
type UploadRequest = { ops: Record<string, unknown>[]; transactionCount: number };

const staleGoalConflict = () => ({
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
    },
  },
});

const connector = () =>
  new DesktopPowerSyncConnector(
    { getAccessToken: async () => 'test' },
    new AbortController().signal,
  );

function bodyOf(init: RequestInit): UploadBody {
  return JSON.parse(String(init.body)) as UploadBody;
}

/** Records one entry per request so assertions can see the batch boundaries. */
function record(init: RequestInit): UploadRequest {
  const body = bodyOf(init);
  return {
    transactionCount: body.transactions.length,
    ops: body.transactions.flatMap((transaction) => transaction.ops),
  };
}

describe('batched PowerSync CRUD uplink', () => {
  let root: string;
  let db: PowerSyncDatabase;
  const open = async () => {
    db = new PowerSyncDatabase({
      schema,
      database: {
        dbFilename: `${root}/powersync.sqlite`,
        openWorker: (file, options) => new Worker(file, { ...options, execArgv: [] }),
      },
    });
    await db.waitForReady();
  };
  beforeEach(async () => {
    sdk.logs.info.mockReset();
    sdk.logs.warn.mockReset();
    sdk.logs.error.mockReset();
    root = await mkdtemp(`${tmpdir()}/uplink-batch-`);
    await open();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });

  const queueSize = async () =>
    (await db.get<{ rows: number; transactions: number }>(
      'SELECT COUNT(*) AS rows, COUNT(DISTINCT tx_id) AS transactions FROM ps_crud',
    ))!;

  it('signals a rejected session and preserves local edits until the retry succeeds', async () => {
    const onUnauthorized = vi.fn();
    const client = new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test', onUnauthorized },
      new AbortController().signal,
    );
    await db.execute(
      "INSERT INTO task_plans(id,identity_id,title) VALUES ('plan','owner','offline')",
    );
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockImplementation(async (_url: unknown, init: RequestInit) => acceptedUpload(init)),
    );
    await expect(client.fetchCredentials()).rejects.toThrow(/401/);
    await expect(client.uploadData(db)).rejects.toThrow(/401/);
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect((await queueSize()).rows).toBe(1);
    await client.uploadData(db);
    expect((await queueSize()).rows).toBe(0);
  });

  it('atomically rebinds a winning label, later edits and both link keys before retrying the original transactions', async () => {
    const identityId = 'owner';
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        "INSERT INTO labels(id,identity_id,name,normalized_name) VALUES ('local','owner','Work','work')",
      );
      await tx.execute(
        "INSERT INTO goal_labels(id,identity_id,goal_id,label_id) VALUES ('owner:g:local','owner','g','local')",
      );
      await tx.execute(
        "INSERT INTO task_plans(id,identity_id,title) VALUES ('plan','owner','sibling')",
      );
    });
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        "INSERT INTO task_labels(id,identity_id,task_plan_id,label_id) VALUES ('owner:t:local','owner','t','local')",
      );
      await tx.execute(
        "INSERT INTO task_labels(id,identity_id,task_plan_id,label_id) VALUES ('owner:old:local','owner','old','local')",
      );
    });
    await db.execute("DELETE FROM task_labels WHERE task_plan_id='old'");
    await db.execute("UPDATE labels SET color='#aabbcc' WHERE id='local'");
    const before = await db.getAll('SELECT id,tx_id FROM ps_crud ORDER BY id');
    const conflict = {
      ok: false,
      code: 409,
      error: {
        code: 'CONFLICT',
        context: {
          code: 'label_identity_conflict',
          identityId,
          rowId: 'local',
          canonicalId: 'web',
          normalizedName: 'work',
        },
      },
    };
    const head = (await collectCrudUploadBatch(db, 3))!;
    expect(head.transactions).toHaveLength(1);
    expect(
      await recoverLabelCanonicalId(db, head.ops, {
        ...conflict,
        error: { ...conflict.error, context: { ...conflict.error.context, identityId: 'other' } },
      }),
    ).toBe(false);
    expect(await db.getAll('SELECT id,tx_id FROM ps_crud ORDER BY id')).toEqual(before);
    const requests: UploadBody[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        requests.push(bodyOf(init));
        if (requests.length === 1) {
          // The canonical label also arrived on the download stream.
          await db.execute("INSERT INTO ps_data__labels(id,data) VALUES ('web',?)", [
            JSON.stringify({
              identity_id: 'owner',
              name: 'WORK',
              normalized_name: 'work',
              color: '#cccccc',
            }),
          ]);
          // A new association entered the queue after the request left.
          await db.execute(
            "INSERT INTO goal_labels(id,identity_id,goal_id,label_id) VALUES ('owner:late:local','owner','late','local')",
          );
          return Response.json(conflict, { status: 409 });
        }
        if (requests.length === 2) return Response.json({ ok: false }, { status: 503 });
        return acceptedUpload(init);
      }),
    );
    await expect(connector().uploadData(db)).rejects.toThrow(/CRUD upload failed: 503/);
    expect(
      (await db.getAll('SELECT id,tx_id FROM ps_crud ORDER BY id')).slice(0, before.length),
    ).toEqual(before);
    expect(requests[1]!.transactions.map((tx) => tx.ops.length)).toEqual([3, 2, 1, 1, 1]);
    expect(requests[1]!.transactions[0]!.transactionId).not.toBe(
      head.transactions[0]!.transactionId,
    );
    expect(requests[1]!.transactions.flatMap((tx) => tx.ops)).toMatchObject([
      { id: 'web', type: 'labels', op: 'PUT' },
      { id: 'owner:g:web', type: 'goal_labels', data: { label_id: 'web' } },
      { id: 'plan', type: 'task_plans', data: { title: 'sibling' } },
      { id: 'owner:t:web', type: 'task_labels', data: { label_id: 'web' } },
      { id: 'owner:old:web', type: 'task_labels', data: { label_id: 'web' } },
      { id: 'owner:old:web', op: 'DELETE', old: { task_plan_id: 'old', label_id: 'web' } },
      { id: 'web', op: 'PATCH', data: { color: '#aabbcc' } },
      { id: 'owner:late:web', data: { label_id: 'web' } },
    ]);
    await db.close();
    await open();
    expect(await db.getAll('SELECT id,name,color FROM labels')).toEqual([
      { id: 'web', name: 'WORK', color: '#aabbcc' },
    ]);
    expect(await db.getAll('SELECT id,label_id FROM goal_labels ORDER BY id')).toEqual([
      { id: 'owner:g:web', label_id: 'web' },
      { id: 'owner:late:web', label_id: 'web' },
    ]);
    expect(await db.getAll('SELECT id,label_id FROM task_labels')).toEqual([
      { id: 'owner:t:web', label_id: 'web' },
    ]);
    await connector().uploadData(db);
    expect(requests[2]).toEqual(requests[1]);
    expect(await countPendingSyncChanges(db)).toBe(0);
  });

  it('uploads several whole local transactions in one request and clears them all', async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'one')`,
      );
      await tx.execute(
        `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-2', 'owner', 'two')`,
      );
    });
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'r')`,
      );
    });
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-3', 'owner', 'three')`,
    );
    expect(await queueSize()).toEqual({ rows: 4, transactions: 3 });

    const requests: UploadRequest[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        requests.push(record(init));
        expect(await queueSize()).toEqual({ rows: 4, transactions: 3 });
        return acceptedUpload(init);
      }),
    );

    await connector().uploadData(db);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.transactionCount).toBe(3);
    expect(requests[0]!.ops.map((op) => op.id)).toEqual([
      'plan-1',
      'plan-2',
      'routine-1',
      'plan-3',
    ]);
    // Completing the last transaction of the batch acknowledges every one of them.
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
    expect(sdk.logs.info).toHaveBeenCalledWith(
      'Uploading CRUD batch',
      expect.objectContaining({
        opCount: 4,
        txCount: 3,
        tableCounts: { task_plans: 3, routine_definitions: 1 },
      }),
    );
    expect(sdk.logs.info).toHaveBeenCalledWith(
      'CRUD batch uploaded successfully',
      expect.objectContaining({ opCount: 4, txCount: 3 }),
    );
  });

  it('keeps a single local transaction at exactly one request', async () => {
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'one')`,
    );
    const fetchSpy = vi.fn(async (_url: unknown, init: RequestInit) => {
      expect(record(init).transactionCount).toBe(1);
      return acceptedUpload(init);
    });
    vi.stubGlobal('fetch', fetchSpy);

    await connector().uploadData(db);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
  });

  it('drains a 100-row backlog in at most three requests without splitting a transaction', async () => {
    // 50 local transactions x 2 rows = 100 queued rows, the issue's acceptance case.
    for (let index = 0; index < 50; index++) {
      await db.writeTransaction(async (tx) => {
        await tx.execute(
          `INSERT INTO task_plans(id, identity_id, title) VALUES (?, 'owner', 'a')`,
          [`plan-a-${index}`],
        );
        await tx.execute(
          `INSERT INTO task_plans(id, identity_id, title) VALUES (?, 'owner', 'b')`,
          [`plan-b-${index}`],
        );
      });
    }
    expect(await queueSize()).toEqual({ rows: 100, transactions: 50 });

    const requests: UploadRequest[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        requests.push(record(init));
        return acceptedUpload(init);
      }),
    );

    await connector().uploadData(db);

    expect(requests.length).toBeLessThanOrEqual(3);
    expect(requests.reduce((total, request) => total + request.ops.length, 0)).toBe(100);
    // Each request carries whole transactions only: every local transaction lands
    // in exactly one request, never split across two (ADR-125 no-half-write).
    for (const request of requests) {
      expect(request.ops.length % 2).toBe(0);
      const transactionIds = new Set(request.ops.map((op) => op.tx_id));
      expect(transactionIds.size).toBe(request.transactionCount);
      expect(request.ops.length).toBeLessThanOrEqual(UPLOAD_BATCH_MAX_OPS + 2);
    }
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
  });

  it('drops only the conflicted row inside a cross-transaction batch and retries the rest', async () => {
    await db.execute(`INSERT INTO ps_data__goals(id, data) VALUES ('goal-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        name: 'Base',
        status: 'Active',
        version: 1,
        updated_at: '2026-12-01T00:00:00.000Z',
      }),
    ]);
    // Three local transactions, one of them the stale goal edit.
    await db.execute(`UPDATE goals SET name = 'Local edit', version = 2 WHERE id = 'goal-1'`);
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'r')`,
    );
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'survivor')`,
    );
    expect(await queueSize()).toEqual({ rows: 3, transactions: 3 });

    const requests: UploadRequest[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const request = record(init);
        requests.push(request);
        if (request.ops.some((op) => op.type === 'goals')) {
          expect(request.transactionCount).toBe(3);
          // The whole batch is refused, so nothing was acknowledged.
          expect(await queueSize()).toEqual({ rows: 3, transactions: 3 });
          return Response.json(staleGoalConflict(), { status: 409 });
        }
        return acceptedUpload(init);
      }),
    );

    await connector().uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.ops.map((op) => op.type)).toEqual(['routine_definitions', 'task_plans']);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
    expect(
      await db.getAll(
        'SELECT table_name, row_id, incoming_version, current_version FROM desktop_sync_row_conflicts',
      ),
    ).toEqual([
      {
        table_name: 'goals',
        row_id: 'goal-1',
        incoming_version: 2,
        current_version: 2,
      },
    ]);
  });

  it('journals a permanently rejected local transaction and retries the rest', async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'rejected-a')`,
      );
      await tx.execute(
        `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-2', 'owner', 'rejected-b')`,
      );
    });
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'survivor')`,
    );
    expect(await queueSize()).toEqual({ rows: 3, transactions: 2 });

    const requests: UploadRequest[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const request = record(init);
        requests.push(request);
        if (requests.length === 1) {
          expect(request.transactionCount).toBe(2);
          // The whole original SQLite transaction is refused; none of its rows
          // was acknowledged server-side.
          expect(await queueSize()).toEqual({ rows: 3, transactions: 2 });
          return Response.json(
            {
              ok: false,
              code: 422,
              error: {
                code: 'VALIDATION_ERROR',
                message: 'Sync transaction 1 of 2 rejected',
                context: {
                  code: 'sync_transaction_rejected',
                  identityId: 'owner',
                  transactionIndex: 0,
                  transactionCount: 2,
                  operationIndex: 1,
                  operation: { op: 'PUT', type: 'task_plans', id: 'plan-2' },
                  prismaCode: 'P2003',
                },
              },
            },
            { status: 422 },
          );
        }
        return acceptedUpload(init);
      }),
    );

    await connector().uploadData(db);

    expect(requests).toHaveLength(2);
    expect(requests[1]!.ops.map((op) => op.id)).toEqual(['routine-1']);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
    const journal = await db.getAll<{
      table_name: string;
      row_id: string;
      reason: string;
      payload: string;
    }>('SELECT table_name, row_id, reason, payload FROM desktop_sync_row_conflicts');
    expect(journal).toHaveLength(1);
    expect(await countPendingSyncChanges(db)).toBe(1);
    expect(journal[0]).toMatchObject({
      table_name: '*',
      row_id: expect.stringMatching(/^tx:\d+$/),
      reason: 'permanent_rejection',
    });
    expect(JSON.parse(journal[0]!.payload)).toMatchObject({
      code: 'sync_transaction_rejected',
      prismaCode: 'P2003',
      transactionIndex: 0,
      transactionCount: 2,
      operationIndex: 1,
      operation: { op: 'PUT', type: 'task_plans', id: 'plan-2' },
      ops: [
        expect.objectContaining({ id: 'plan-1', type: 'task_plans' }),
        expect.objectContaining({ id: 'plan-2', type: 'task_plans' }),
      ],
    });
  });

  it('keeps the queue when a rejection does not prove the local transaction', async () => {
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'kept')`,
    );
    const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            ok: false,
            code: 422,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Sync transaction 9 of 9 rejected',
              context: {
                code: 'sync_transaction_rejected',
                identityId: 'owner',
                transactionIndex: 8,
                transactionCount: 9,
                operationIndex: 0,
                operation: { op: 'PUT', type: 'task_plans', id: 'plan-1' },
              },
            },
          },
          { status: 422 },
        ),
      ),
    );

    await expect(connector().uploadData(db)).rejects.toThrow(/CRUD upload failed: 422/);

    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
    expect(
      await db.getAll(`SELECT name FROM sqlite_master WHERE name = 'desktop_sync_row_conflicts'`),
    ).toEqual([]);
  });

  it('retains original transaction identities across response loss, restart and a longer batch', async () => {
    const add = (id: string) =>
      db.execute("INSERT INTO task_plans(id, identity_id, title) VALUES (?, 'owner', 'plan')", [
        id,
      ]);
    await add('before');
    let committed = '';
    const requests: string[][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const ids = bodyOf(init).transactions.map((tx) => tx.transactionId);
        requests.push(ids);
        if (requests.length === 1) {
          committed = ids[0]!;
          throw new Error('response lost');
        }
        if (requests.length === 2) {
          expect(ids[0]).toBe(committed);
          expect(ids[1]).not.toBe(committed);
          return acceptedUpload(init, 1);
        }
        expect(await queueSize()).toEqual({ rows: 1, transactions: 1 });
        return acceptedUpload(init);
      }),
    );
    await expect(connector().uploadData(db)).rejects.toThrow('response lost');
    await db.close();
    await open();
    await add('after');
    await connector().uploadData(db);
    expect(requests).toEqual([[committed], [committed, requests[1]![1]], [requests[1]![1]]]);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
  });

  it('never clears the queue on an absent or mismatched transaction receipt', async () => {
    await db.execute(
      "INSERT INTO task_plans(id, identity_id, title) VALUES ('unconfirmed', 'owner', 'plan')",
    );
    for (const data of [{}, { transactionIds: [] }, { transactionIds: ['wrong'] }]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ ok: true, data })),
      );
      await expect(connector().uploadData(db)).rejects.toThrow('Invalid CRUD transaction receipt');
      expect(await queueSize()).toEqual({ rows: 1, transactions: 1 });
    }
  });

  it('keeps every queued transaction after a failed batch so the retry can resend them', async () => {
    await db.execute(`INSERT INTO ps_data__goals(id, data) VALUES ('goal-1', ?)`, [
      JSON.stringify({
        identity_id: 'owner',
        name: 'Base',
        status: 'Active',
        version: 1,
        updated_at: '2026-12-01T00:00:00.000Z',
      }),
    ]);
    await db.execute(`UPDATE goals SET name = 'Local edit', version = 2 WHERE id = 'goal-1'`);
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-1', 'owner', 'survivor')`,
    );
    const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: false }, { status: 503 })),
    );

    await expect(connector().uploadData(db)).rejects.toThrow(/CRUD upload failed: 503/);

    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        expect(record(init).transactionCount).toBe(2);
        return acceptedUpload(init);
      }),
    );
    await connector().uploadData(db);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
  });

  it('retries a 413 with a shorter whole prefix and retains an indivisible rejected head', async () => {
    for (const id of ['a', 'b', 'c']) {
      await db.execute(
        "INSERT INTO task_plans(id, identity_id, title) VALUES (?, 'owner', 'test')",
        [id],
      );
    }
    const requests: string[][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        requests.push(record(init).ops.map((op) => String(op.id)));
        return requests.length === 2 ? acceptedUpload(init) : new Response(null, { status: 413 });
      }),
    );
    await expect(connector().uploadData(db)).rejects.toThrow(/CRUD upload failed: 413/);
    expect(requests).toEqual([['a', 'b', 'c'], ['a'], ['b']]);
    expect(await queueSize()).toEqual({ rows: 2, transactions: 2 });
  });

  it('defers a later transaction crossing either the operation or serialized request limit', async () => {
    await db.execute(
      "INSERT INTO task_plans(id, identity_id, title) VALUES ('a', 'owner', 'test')",
    );
    await db.execute(
      "INSERT INTO task_plans(id, identity_id, title) VALUES ('b', 'owner', '中文'), ('c', 'owner', 'test')",
    );
    const batch = await collectCrudUploadBatch(db);
    const size = Buffer.byteLength(
      JSON.stringify({
        transactions: batch!.transactions.map(({ transactionId, ops }) => ({ transactionId, ops })),
      }),
    );
    expect((await collectCrudUploadBatch(db, 2))?.ops).toHaveLength(1);
    expect((await collectCrudUploadBatch(db, 3, size - 1))?.ops).toHaveLength(1);
    expect((await collectCrudUploadBatch(db, 3, size))?.ops).toHaveLength(3);
  });

  it('stops collecting at the op cap and never splits the transaction that crosses it', async () => {
    await db.writeTransaction(async (tx) => {
      for (let index = 0; index < 4; index++) {
        await tx.execute(
          `INSERT INTO task_plans(id, identity_id, title) VALUES (?, 'owner', 'group')`,
          [`plan-group-${index}`],
        );
      }
    });
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-tail', 'owner', 'tail')`,
    );

    const first = await collectCrudUploadBatch(db, 2);
    expect(first?.transactions).toHaveLength(1);
    expect(first?.ops).toHaveLength(4);
    expect(first?.transactions[0]!.ops).toHaveLength(4);
    expect(first?.transactions[0]?.transactionId).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stops collecting at the byte budget so a wide batch cannot exceed the body limit', async () => {
    // Two ~4KB transactions: each fits alone, together they exceed 6KB.
    const wide = 'x'.repeat(4 * 1024);
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-wide-1', 'owner', ?)`,
      [wide],
    );
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-wide-2', 'owner', ?)`,
      [wide],
    );

    const first = await collectCrudUploadBatch(db, UPLOAD_BATCH_MAX_OPS, 6 * 1024);
    expect(first?.transactions).toHaveLength(1);
    expect(first?.ops.map((op) => op.id)).toEqual(['plan-wide-1']);
  });

  it('still uploads a single transaction that alone exceeds the byte budget', async () => {
    // The per-transaction upload had no size bound either; an oversized row must
    // not become permanently unuploadable by failing collection.
    await db.execute(
      `INSERT INTO task_plans(id, identity_id, title) VALUES ('plan-huge', 'owner', ?)`,
      ['x'.repeat(8 * 1024)],
    );

    const batch = await collectCrudUploadBatch(db, UPLOAD_BATCH_MAX_OPS, 1024);
    expect(batch?.transactions).toHaveLength(1);
    expect(batch?.ops.map((op) => op.id)).toEqual(['plan-huge']);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        expect(record(init).transactionCount).toBe(1);
        return acceptedUpload(init);
      }),
    );
    await connector().uploadData(db);
    expect(await queueSize()).toEqual({ rows: 0, transactions: 0 });
  });
});
