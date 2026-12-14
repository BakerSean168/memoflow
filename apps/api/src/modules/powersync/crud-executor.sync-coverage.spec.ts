import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { PowerSyncDatabase } from '@powersync/node';
import { describe, expect, it, vi } from 'vitest';
import {
  POWERSYNC_UPLOAD_TABLES,
  executeCrudBatch,
  executeCrudUpload,
  type CrudOperation,
} from './crud-executor.js';

const IDENTITY_ID = 'identity-1';
const repoRoot = resolve(__dirname, '../../../../..');

function simpleDelegate() {
  return {
    upsert: vi.fn().mockResolvedValue(undefined),
    createMany: vi.fn().mockResolvedValue({ count: 1 }),
    findFirst: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(undefined),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

function compoundDelegate() {
  return {
    upsert: vi.fn().mockResolvedValue(undefined),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

function createTx() {
  return {
    label: simpleDelegate(),
    goalLabel: compoundDelegate(),
    taskLabel: compoundDelegate(),
    routineProtocolDefinition: simpleDelegate(),
    routineProtocolSession: simpleDelegate(),
    schedulingReconcileOperation: simpleDelegate(),
    notificationDeliveryDecisionRecord: simpleDelegate(),
    notificationDispatchOutbox: simpleDelegate(),
  };
}

async function upload(tx: ReturnType<typeof createTx>, ops: CrudOperation[]): Promise<void> {
  await executeCrudBatch(
    {
      async $transaction<T>(callback: (value: ReturnType<typeof createTx>) => Promise<T>) {
        return callback(tx);
      },
    } as never,
    IDENTITY_ID,
    [{ ops }],
  );
}

describe('PowerSync CRUD upload coverage for every locally writable synced table', () => {
  it('retires only the owner’s committed prefix before applying any new work', async () => {
    const receipts = new Set<string>();
    const tx = {
      inboxReceipt: {
        async createMany({ data }: { data: { id: string }[] }) {
          const before = receipts.size;
          data.forEach((row) => receipts.add(row.id));
          return { count: receipts.size - before };
        },
        async findMany({ where }: { where: { id: { in: string[] } } }) {
          return where.id.in.filter((id) => receipts.has(id)).map((id) => ({ id }));
        },
      },
      schedule: simpleDelegate(),
      userPreferenceRecord: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'p',
          identityId: IDENTITY_ID,
          namespace: 'presentation',
          revision: 1,
        }),
        createMany: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const db = { $transaction: async <T>(work: (delegate: typeof tx) => Promise<T>) => work(tx) };
    const calendar = {
      transactionId: 'a'.repeat(64),
      ops: [
        {
          op: 'PUT' as const,
          type: 'schedules',
          id: 's',
          data: { title: 'Calendar', version: 1 },
        },
      ],
    };
    const preference = {
      transactionId: 'b'.repeat(64),
      ops: [
        {
          op: 'PATCH' as const,
          type: 'user_preference_records',
          id: 'p',
          data: { revision: 2, payload: JSON.stringify({ theme: 'dark', language: 'zh-CN' }) },
        },
      ],
    };
    const later = { ...calendar, transactionId: 'c'.repeat(64) };
    const committed = await executeCrudUpload(db, IDENTITY_ID, [calendar, preference]);
    tx.userPreferenceRecord.findUnique.mockResolvedValue({
      id: 'p',
      identityId: IDENTITY_ID,
      namespace: 'presentation',
      revision: 3,
      payload: { theme: 'light', language: 'zh-CN' },
    });
    expect(await executeCrudUpload(db, IDENTITY_ID, [calendar, preference, later])).toEqual(
      committed,
    );
    expect(tx.schedule.createMany).toHaveBeenCalledOnce();
    expect(tx.userPreferenceRecord.findUnique).toHaveBeenCalledOnce();
    expect(tx.userPreferenceRecord.updateMany).toHaveBeenCalledOnce();
    await executeCrudUpload(db, IDENTITY_ID, [later]);
    await executeCrudUpload(db, 'other-owner', [calendar]);
    expect(tx.schedule.createMany).toHaveBeenCalledTimes(3);
  });

  it('persists labels through the Prisma label delegate with the authenticated identity', async () => {
    const tx = createTx();

    await upload(tx, [
      {
        op: 'PUT',
        type: 'labels',
        id: 'label-1',
        data: {
          identity_id: 'spoofed-identity',
          name: 'Work',
          normalized_name: 'work',
          color: '#fff',
          created_at: '2026-09-01T00:00:00.000Z',
          updated_at: '2026-09-01T00:00:00.000Z',
        },
      },
      {
        op: 'PUT',
        type: 'labels',
        id: 'label-2',
        data: { name: 'Home', normalized_name: 'home' },
      },
    ]);

    expect(tx.label.createMany).toHaveBeenCalledTimes(2);
    expect(tx.label.createMany).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        id: 'label-1',
        identityId: IDENTITY_ID,
        name: 'Work',
        normalizedName: 'work',
      }),
      skipDuplicates: true,
    });
    expect(tx.label.createMany).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        id: 'label-2',
        identityId: IDENTITY_ID,
        name: 'Home',
        normalizedName: 'home',
      }),
      skipDuplicates: true,
    });
    expect(tx.label.upsert).not.toHaveBeenCalled();
  });

  it('returns the owning label id as a recoverable conflict before any link is acknowledged', async () => {
    const tx = createTx();
    tx.label.createMany.mockResolvedValueOnce({ count: 0 });
    tx.label.findFirst.mockResolvedValueOnce({ id: 'canonical' });
    const batch: CrudOperation[] = [
      { type: 'labels', op: 'PUT', id: 'desktop', data: { name: 'Work', normalized_name: 'work' } },
      { type: 'goal_labels', op: 'PUT', id: 'link', data: { label_id: 'desktop', goal_id: 'g' } },
    ];
    await expect(upload(tx, batch)).rejects.toMatchObject({
      code: 'label_identity_conflict',
      rowId: 'desktop',
      canonicalId: 'canonical',
      normalizedName: 'work',
    });
    expect(tx.label.findFirst).toHaveBeenCalledWith({
      where: { identityId: IDENTITY_ID, normalizedName: 'work' },
      select: { id: true },
    });
    expect(tx.goalLabel.upsert).not.toHaveBeenCalled();
    tx.label.createMany.mockResolvedValueOnce({ count: 0 });
    tx.label.findFirst.mockResolvedValueOnce({ id: 'canonical' });
    await upload(tx, [
      { ...batch[0]!, id: 'canonical' },
      { ...batch[1]!, data: { label_id: 'canonical', goal_id: 'g' } },
    ]);
    expect(tx.goalLabel.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { identityId: IDENTITY_ID, goalId: 'g', labelId: 'canonical' },
      }),
    );
  });

  it.each([
    {
      table: 'goal_labels',
      delegate: 'goalLabel' as const,
      data: { identity_id: 'spoofed-identity', goal_id: 'goal-1', label_id: 'label-1' },
      old: { goal_id: 'goal-1', label_id: 'label-1' },
      where: {
        identityId_goalId_labelId: {
          identityId: IDENTITY_ID,
          goalId: 'goal-1',
          labelId: 'label-1',
        },
      },
      create: {
        identityId: IDENTITY_ID,
        goalId: 'goal-1',
        labelId: 'label-1',
      },
    },
    {
      table: 'task_labels',
      delegate: 'taskLabel' as const,
      data: { identity_id: 'spoofed-identity', task_plan_id: 'task-1', label_id: 'label-1' },
      old: { task_plan_id: 'task-1', label_id: 'label-1' },
      where: {
        identityId_taskPlanId_labelId: {
          identityId: IDENTITY_ID,
          taskPlanId: 'task-1',
          labelId: 'label-1',
        },
      },
      create: {
        identityId: IDENTITY_ID,
        taskPlanId: 'task-1',
        labelId: 'label-1',
      },
    },
  ])('persists $table link rows by their composite business key', async (testCase) => {
    const tx = createTx();

    await upload(tx, [
      {
        op: 'PUT',
        type: testCase.table,
        id: `${IDENTITY_ID}:local-row`,
        data: testCase.data,
      },
    ]);

    expect(tx[testCase.delegate].upsert).toHaveBeenCalledWith({
      where: testCase.where,
      create: testCase.create,
      update: {},
    });

    // The real SDK sends DELETE with only the row id and tracked old values.
    await upload(tx, [
      {
        op: 'DELETE',
        type: testCase.table,
        id: `${IDENTITY_ID}:local-row`,
        old: testCase.old,
      },
    ]);
    expect(tx[testCase.delegate].deleteMany).toHaveBeenCalledWith({
      where: testCase.create,
    });
  });

  it('uploads the real SDK label-link DELETE shape without a data payload', async () => {
    const root = await mkdtemp(`${tmpdir()}/powersync-label-link-`);
    const database = new PowerSyncDatabase({
      schema: PowerSyncAppSchema,
      database: { dbFilename: `${root}/powersync.sqlite` },
    });
    try {
      await database.waitForReady();
      // The local-only Attention projection must never enter the upload queue.
      await database.execute(
        `INSERT INTO ai_conversation_attention(
           id, identity_id, runtime_kind, conversation_id, run_id, run_sequence,
           state, revision, seen_revision, run_started_at, updated_at
         ) VALUES ('attention-1', ?, 'native', 'conversation-1', 'run-1', 1, 'working', 1, 0, 1, 1)`,
        [IDENTITY_ID],
      );
      expect(await database.getNextCrudTransaction()).toBeNull();

      const rowId = `${IDENTITY_ID}:goal-1:label-1`;
      await database.execute(`INSERT INTO ps_data__goal_labels(id, data) VALUES (?, ?)`, [
        rowId,
        JSON.stringify({
          identity_id: IDENTITY_ID,
          goal_id: 'goal-1',
          label_id: 'label-1',
        }),
      ]);
      await database.execute(`DELETE FROM goal_labels WHERE id = ?`, [rowId]);

      const transaction = await database.getNextCrudTransaction();
      expect(transaction).not.toBeNull();
      const entry = transaction!.crud[0]!.toJSON() as Record<string, unknown>;
      expect(entry).toMatchObject({
        op: 'DELETE',
        type: 'goal_labels',
        id: rowId,
        old: { goal_id: 'goal-1', label_id: 'label-1' },
      });
      // PowerSync serializes DELETE with `data` unset; the tracked old values
      // are the only source of the composite business key.
      expect(entry.data).toBeUndefined();

      const tx = createTx();
      await upload(tx, [
        {
          op: 'DELETE',
          type: 'goal_labels',
          id: rowId,
          old: entry.old as Record<string, string>,
        },
      ]);
      expect(tx.goalLabel.deleteMany).toHaveBeenCalledWith({
        where: { identityId: IDENTITY_ID, goalId: 'goal-1', labelId: 'label-1' },
      });
    } finally {
      await database.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['routine_protocol_definitions', 'routine_protocol_sessions'] as const)(
    'persists %s through its Prisma delegate',
    async (table) => {
      const tx = createTx();
      const delegate =
        table === 'routine_protocol_definitions'
          ? tx.routineProtocolDefinition
          : tx.routineProtocolSession;

      await upload(tx, [
        {
          op: 'PUT',
          type: table,
          id: 'protocol-1',
          data: { identity_id: 'spoofed-identity', name: 'Focus', version: 1 },
        },
      ]);

      expect(delegate.createMany).toHaveBeenCalledWith({
        data: expect.objectContaining({ id: 'protocol-1', identityId: IDENTITY_ID, version: 1 }),
        skipDuplicates: true,
      });
    },
  );

  it('persists scheduling reconcile receipts keyed by operation_id', async () => {
    const tx = createTx();

    await upload(tx, [
      {
        op: 'PUT',
        type: 'scheduling_reconcile_operations',
        id: 'operation-1',
        data: {
          identity_id: 'spoofed-identity',
          owner_type: 'task_plan',
          owner_id: 'task-1',
          status: 'Succeeded',
          desired_count: 1,
          created_count: 1,
          updated_count: 0,
          deleted_count: 0,
          unchanged_count: 0,
          started_at: '2026-09-01T00:00:00.000Z',
          finished_at: '2026-09-01T00:00:01.000Z',
          created_at: '2026-09-01T00:00:00.000Z',
        },
      },
    ]);

    expect(tx.schedulingReconcileOperation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { operationId: 'operation-1' },
        create: expect.objectContaining({
          operationId: 'operation-1',
          identityId: IDENTITY_ID,
          ownerType: 'task_plan',
        }),
      }),
    );
  });

  it.each([
    {
      table: 'notification_delivery_decisions',
      delegate: 'notificationDeliveryDecisionRecord' as const,
      data: {
        identity_id: 'spoofed-identity',
        notification_id: 'notification-1',
        channel: 'email',
        outcome: 'Allowed',
        reason: 'PreferenceAllowed',
      },
    },
    {
      table: 'notification_dispatch_outbox',
      delegate: 'notificationDispatchOutbox' as const,
      data: {
        identity_id: 'spoofed-identity',
        notification_id: 'notification-1',
        source: 'notification',
        occurrence_key: 'occurrence-1',
        channel: 'email',
        payload_json: '{}',
        idempotency_key: 'dispatch-1',
        status: 'Pending',
      },
    },
  ])('persists $table through its Prisma delegate', async (testCase) => {
    const tx = createTx();

    await upload(tx, [
      {
        op: 'PUT',
        type: testCase.table,
        id: 'row-1',
        data: testCase.data,
      },
    ]);

    expect(tx[testCase.delegate].createMany).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: 'row-1', identityId: IDENTITY_ID }),
      skipDuplicates: true,
    });
    expect(tx[testCase.delegate].updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', identityId: IDENTITY_ID },
      data: expect.objectContaining({ identityId: IDENTITY_ID }),
    });
  });

  it('quarantines an unmapped synced table instead of acknowledging a silent drop', async () => {
    const tx = createTx();

    await expect(
      upload(tx, [{ op: 'PUT', type: 'task_goal_outbox', id: 'stale-row', data: {} }]),
    ).rejects.toMatchObject({
      name: 'PowerSyncTransactionRejectedError',
      operation: { op: 'PUT', type: 'task_goal_outbox', id: 'stale-row' },
    });
  });
});

describe('PowerSync sync rules derive deterministic ids for composite-key downloads', () => {
  const syncConfig = readFileSync(resolve(repoRoot, 'docker/powersync/sync-config.yaml'), 'utf8');
  const ruleTables = new Set(
    syncConfig
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .flatMap((line) => [...line.matchAll(/\bFROM\s+([a-z0-9_]+)/gi)].map((match) => match[1]!)),
  );
  const syncedTables = PowerSyncAppSchema.tables
    .filter((table) => !table.localOnly)
    .map((table) => table.name)
    .sort();
  const localTables = PowerSyncAppSchema.tables
    .filter((table) => table.localOnly)
    .map((table) => table.name)
    .sort();

  it('covers every synced table with a download rule and an upload handler', () => {
    expect(syncedTables.filter((table) => !ruleTables.has(table))).toEqual([]);
    expect(syncedTables.filter((table) => !POWERSYNC_UPLOAD_TABLES.has(table))).toEqual([]);
    expect([...ruleTables].filter((table) => !(table in PowerSyncAppSchema.props))).toEqual([]);
  });

  it('keeps local-only tables out of the download rules', () => {
    expect(localTables.filter((table) => ruleTables.has(table))).toEqual([]);
  });

  const cases = [
    {
      table: 'goal_labels',
      columns: ['identity_id', 'goal_id', 'label_id'],
      row: { identity_id: IDENTITY_ID, goal_id: 'goal-1', label_id: 'label-1' },
      expectedId: `${IDENTITY_ID}:goal-1:label-1`,
    },
    {
      table: 'task_labels',
      columns: ['identity_id', 'task_plan_id', 'label_id'],
      row: { identity_id: IDENTITY_ID, task_plan_id: 'task-1', label_id: 'label-1' },
      expectedId: `${IDENTITY_ID}:task-1:label-1`,
    },
    {
      table: 'routine_profile_memberships',
      columns: ['identity_id', 'profile_id', 'routine_id'],
      row: { identity_id: IDENTITY_ID, profile_id: 'profile-1', routine_id: 'routine-1' },
      expectedId: `${IDENTITY_ID}:profile-1:routine-1`,
    },
    {
      table: 'routine_temporary_overrides',
      columns: ['identity_id', 'routine_id'],
      row: { identity_id: IDENTITY_ID, routine_id: 'routine-1' },
      expectedId: `${IDENTITY_ID}:routine-1`,
    },
  ] as const;

  function queryFor(table: string): string {
    const line = syncConfig
      .split('\n')
      .find(
        (candidate) =>
          candidate.trimStart().startsWith('- ') && candidate.includes(`FROM ${table}`),
      );
    if (!line) throw new Error(`Missing sync rule for ${table}`);
    return line.trimStart().replace(/^- /, '').replace('auth.user_id()', `'${IDENTITY_ID}'`);
  }

  it('keeps the sync rule id expression aligned with the client row id encoding', () => {
    for (const testCase of cases) {
      expect(queryFor(testCase.table)).toContain(`${testCase.columns.join(" || ':' || ")} AS id`);
    }
    expect(queryFor('scheduling_reconcile_operations')).toContain('operation_id AS id');
  });

  it('yields the client id and converges a repeated download onto the same local row', () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const testCase of cases) {
        db.exec(
          `CREATE TABLE ${testCase.table} (${testCase.columns
            .map((column) => `${column} TEXT NOT NULL`)
            .join(', ')});`,
        );
        const row = testCase.row as Record<string, string>;
        db.prepare(
          `INSERT INTO ${testCase.table} (${testCase.columns.join(', ')}) VALUES (${testCase.columns
            .map(() => '?')
            .join(', ')})`,
        ).run(...testCase.columns.map((column) => row[column]));

        const downloaded = db.prepare(queryFor(testCase.table)).all() as Array<
          Record<string, string>
        >;
        expect(downloaded).toHaveLength(1);
        expect(downloaded[0]?.id).toBe(testCase.expectedId);

        db.exec(
          `CREATE TABLE ${testCase.table}_local (id TEXT PRIMARY KEY, ${testCase.columns
            .map((column) => `${column} TEXT`)
            .join(', ')});`,
        );
        const apply = db.prepare(
          `INSERT INTO ${testCase.table}_local (id, ${testCase.columns.join(', ')})
           VALUES (?, ${testCase.columns.map(() => '?').join(', ')})
           ON CONFLICT(id) DO UPDATE SET ${testCase.columns
             .map((column) => `${column} = excluded.${column}`)
             .join(', ')}`,
        );
        const applyRow = (downloadedRow: Record<string, string>) =>
          apply.run(downloadedRow.id, ...testCase.columns.map((column) => downloadedRow[column]));
        for (const downloadedRow of downloaded) applyRow(downloadedRow);
        for (const downloadedRow of downloaded) applyRow(downloadedRow);
        const count = db.prepare(`SELECT COUNT(*) AS count FROM ${testCase.table}_local`).get() as {
          count: number;
        };
        expect(count.count).toBe(1);
      }
    } finally {
      db.close();
    }
  });

  it('derives the scheduling receipt id from operation_id and converges repeats', () => {
    const db = new DatabaseSync(':memory:');
    const columns = [
      'identity_id',
      'owner_type',
      'owner_id',
      'status',
      'desired_count',
      'created_count',
      'updated_count',
      'deleted_count',
      'unchanged_count',
      'failure_code',
      'failure_message',
      'failure_retryable',
      'started_at',
      'finished_at',
      'created_at',
    ];
    try {
      db.exec(
        `CREATE TABLE scheduling_reconcile_operations (operation_id TEXT NOT NULL, ${columns
          .map((column) => `${column} TEXT`)
          .join(', ')});`,
      );
      const row: Record<string, string> = {
        operation_id: 'operation-1',
        identity_id: IDENTITY_ID,
        owner_type: 'task_plan',
        owner_id: 'task-1',
        status: 'Succeeded',
        desired_count: '1',
        created_count: '1',
        updated_count: '0',
        deleted_count: '0',
        unchanged_count: '0',
        started_at: '2026-09-01T00:00:00.000Z',
        finished_at: '2026-09-01T00:00:01.000Z',
        created_at: '2026-09-01T00:00:00.000Z',
      };
      db.prepare(
        `INSERT INTO scheduling_reconcile_operations (operation_id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})`,
      ).run(row.operation_id, ...columns.map((column) => row[column] ?? null));

      const downloaded = db.prepare(queryFor('scheduling_reconcile_operations')).all() as Array<
        Record<string, string>
      >;
      expect(downloaded).toHaveLength(1);
      expect(downloaded[0]?.id).toBe('operation-1');
      expect(downloaded[0]).not.toHaveProperty('operation_id');

      db.exec(
        `CREATE TABLE scheduling_reconcile_operations_local (id TEXT PRIMARY KEY, ${columns
          .map((column) => `${column} TEXT`)
          .join(', ')});`,
      );
      const apply = db.prepare(
        `INSERT INTO scheduling_reconcile_operations_local (id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})
         ON CONFLICT(id) DO UPDATE SET ${columns
           .map((column) => `${column} = excluded.${column}`)
           .join(', ')}`,
      );
      const applyRow = (downloadedRow: Record<string, string>) =>
        apply.run(downloadedRow.id, ...columns.map((column) => downloadedRow[column] ?? null));
      for (const downloadedRow of downloaded) applyRow(downloadedRow);
      for (const downloadedRow of downloaded) applyRow(downloadedRow);
      const count = db
        .prepare('SELECT COUNT(*) AS count FROM scheduling_reconcile_operations_local')
        .get() as { count: number };
      expect(count.count).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('generic PowerSync writes stay inside the authenticated identity', () => {
  const OWNER = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';

  type Row = Record<string, unknown>;

  function rowMatches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && 'lt' in value) {
        return Number(row[key]) < Number((value as { lt: unknown }).lt);
      }
      return row[key] === value;
    });
  }

  function tenantTable(initial: Row[] = []) {
    const rows = initial.map((row) => ({ ...row }));
    return {
      rows,
      findFirst: vi.fn(
        async ({ where }: { where: Row }) => rows.find((row) => rowMatches(row, where)) ?? null,
      ),
      findMany: vi.fn(async ({ where }: { where?: Row } = {}) =>
        rows.filter((row) => rowMatches(row, where ?? {})).map((row) => ({ ...row })),
      ),
      createMany: vi.fn(
        async ({ data, skipDuplicates }: { data: Row | Row[]; skipDuplicates?: boolean }) => {
          const items = Array.isArray(data) ? data : [data];
          let count = 0;
          for (const item of items) {
            if (rows.some((row) => row.id === item.id)) {
              if (!skipDuplicates) throw Object.assign(new Error('unique'), { code: 'P2002' });
              continue;
            }
            rows.push({ ...item });
            count += 1;
          }
          return { count };
        },
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const matched = rows.filter((row) => rowMatches(row, where));
        for (const row of matched) Object.assign(row, data);
        return { count: matched.length };
      }),
      update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = rows.find((candidate) => rowMatches(candidate, where));
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' });
        Object.assign(row, data);
        return { ...row };
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const row = rows.find((candidate) => candidate.id === where.id);
        if (row) {
          Object.assign(row, update);
          return { ...row };
        }
        rows.push({ ...create });
        return { ...create };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Row }) => {
        const matched = rows.filter((row) => rowMatches(row, where));
        for (const row of matched) {
          const index = rows.indexOf(row);
          if (index >= 0) rows.splice(index, 1);
        }
        return { count: matched.length };
      }),
    };
  }

  const tables = [
    {
      table: 'key_results',
      delegate: 'keyResult' as const,
      data: { goal_id: 'goal-1', title: 'Owner result', aggregation_method: 'Sum' },
      stored: { goalId: 'goal-1', title: 'Owner result', aggregationMethod: 'Sum' },
      patch: { title: 'Stolen' },
    },
    {
      table: 'task_plan_history',
      delegate: 'taskPlanHistory' as const,
      data: { plan_id: 'plan-1', action: 'Created', changes: '{}' },
      stored: { planId: 'plan-1', action: 'Created', changes: '{}' },
      patch: { action: 'Stolen' },
    },
  ];

  it.each(tables)(
    'rejects a cross-identity $table PUT without rewriting its owner',
    async ({ table, delegate, data, stored }) => {
      const tableDelegate = tenantTable();
      const tx = { [delegate]: tableDelegate, taskPlanHistory: tableDelegate };
      tableDelegate.rows.push({ id: 'row-1', identityId: OWNER, ...stored });

      await expect(
        executeCrudBatch(
          {
            async $transaction<T>(callback: (value: typeof tx) => Promise<T>) {
              return callback(tx);
            },
          } as never,
          OTHER,
          [
            {
              ops: [{ op: 'PUT', type: table, id: 'row-1', data: { ...data, identity_id: OTHER } }],
            },
          ],
        ),
      ).rejects.toMatchObject({ code: 'row_identity_conflict', table, rowId: 'row-1' });

      expect(tableDelegate.rows).toEqual([{ id: 'row-1', identityId: OWNER, ...stored }]);
    },
  );

  it.each(tables)(
    'ignores a cross-identity $table PATCH, including its identity_id payload',
    async ({ table, delegate, stored, patch }) => {
      const tableDelegate = tenantTable();
      const tx = { [delegate]: tableDelegate, taskPlanHistory: tableDelegate };
      tableDelegate.rows.push({ id: 'row-1', identityId: OWNER, ...stored });

      await executeCrudBatch(
        {
          async $transaction<T>(callback: (value: typeof tx) => Promise<T>) {
            return callback(tx);
          },
        } as never,
        OTHER,
        [
          {
            ops: [
              { op: 'PATCH', type: table, id: 'row-1', data: { ...patch, identity_id: OTHER } },
            ],
          },
        ],
      );

      expect(tableDelegate.rows).toEqual([{ id: 'row-1', identityId: OWNER, ...stored }]);
    },
  );

  it.each(tables)('ignores a cross-identity $table DELETE', async ({ table, delegate, stored }) => {
    const tableDelegate = tenantTable();
    const tx = { [delegate]: tableDelegate, taskPlanHistory: tableDelegate };
    tableDelegate.rows.push({ id: 'row-1', identityId: OWNER, ...stored });

    await executeCrudBatch(
      {
        async $transaction<T>(callback: (value: typeof tx) => Promise<T>) {
          return callback(tx);
        },
      } as never,
      OTHER,
      [{ ops: [{ op: 'DELETE', type: table, id: 'row-1' }] }],
    );

    expect(tableDelegate.rows).toEqual([{ id: 'row-1', identityId: OWNER, ...stored }]);
  });

  it.each(tables)(
    'still creates, updates and deletes an owned $table row',
    async ({ table, delegate, data, stored, patch }) => {
      const tableDelegate = tenantTable();
      const tx = { [delegate]: tableDelegate, taskPlanHistory: tableDelegate };
      const db = {
        async $transaction<T>(callback: (value: typeof tx) => Promise<T>) {
          return callback(tx);
        },
      } as never;

      await executeCrudBatch(db, OWNER, [
        { ops: [{ op: 'PUT', type: table, id: 'row-1', data: { ...data, identity_id: OWNER } }] },
      ]);
      expect(tableDelegate.rows).toEqual([{ id: 'row-1', identityId: OWNER, ...stored }]);

      await executeCrudBatch(db, OWNER, [
        {
          ops: [
            {
              op: 'PATCH',
              type: table,
              id: 'row-1',
              data: { ...patch, identity_id: OTHER },
            },
          ],
        },
      ]);
      expect(tableDelegate.rows).toEqual([{ id: 'row-1', identityId: OWNER, ...stored, ...patch }]);

      await executeCrudBatch(db, OWNER, [{ ops: [{ op: 'DELETE', type: table, id: 'row-1' }] }]);
      expect(tableDelegate.rows).toEqual([]);
    },
  );
});
