import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import {
  countPendingSyncChanges,
  NON_SYNCABLE_LOCAL_CRUD_TABLES,
  serializeCrudTransaction,
} from '../powersync-crud';

describe('serializeCrudTransaction', () => {
  it('preserves the PowerSync SDK JSON shape', () => {
    const transaction = {
      crud: [
        {
          toJSON: vi.fn(() => ({
            op_id: 1,
            op: 'PUT',
            type: 'goals',
            id: 'goal-1',
            tx_id: 99,
            data: { title: 'Write tests' },
          })),
        },
      ],
    } as never;

    const result = serializeCrudTransaction(transaction);

    expect(result).toEqual([
      {
        op_id: 1,
        op: 'PUT',
        type: 'goals',
        id: 'goal-1',
        tx_id: 99,
        data: { title: 'Write tests' },
      },
    ]);
  });

  it('rejects malformed SDK JSON instead of forwarding an untyped payload', () => {
    const transaction = {
      crud: [
        {
          toJSON: vi.fn(() => ({ op: 'PUT', id: 'goal-1' })),
        },
      ],
    } as never;

    expect(() => serializeCrudTransaction(transaction)).toThrow(
      'PowerSync CRUD entry serialized without a table type',
    );
  });
});

describe('non-syncable CRUD classification', () => {
  it('purges only rows from tables the schema marks local-only', () => {
    for (const name of NON_SYNCABLE_LOCAL_CRUD_TABLES) {
      const table = PowerSyncAppSchema.props[name];
      expect(table, `${name} is missing from the PowerSync schema`).toBeDefined();
      // Purging a synced table leaves an un-acknowledged local row behind and
      // the SDK then refuses to apply any later checkpoint.
      expect(table.localOnly, `${name} is synced and must upload instead of being purged`).toBe(
        true,
      );
    }
  });

  it('keeps the bootstrap Account row local instead of syncable', () => {
    // Account is written before the first checkpoint. A synced declaration
    // leaves local data the SDK cannot reconcile, so the checkpoint never
    // applies. It remains listed for legacy queued rows from older builds.
    expect(PowerSyncAppSchema.props.accounts.localOnly).toBe(true);
    expect(NON_SYNCABLE_LOCAL_CRUD_TABLES).toContain('accounts');
  });

  it('purges the desktop task-goal outbox instead of uploading it', () => {
    // The server outbox is keyed by event_id; the generic upload path assumes
    // an `id` column. A queued outbox row blocked every later batch.
    expect(PowerSyncAppSchema.props.task_goal_outbox.localOnly).toBe(true);
    expect(NON_SYNCABLE_LOCAL_CRUD_TABLES).toContain('task_goal_outbox');
  });
});

function createDebtDatabase(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT);
    CREATE TABLE account_profile_sync_outbox (
      id TEXT PRIMARY KEY,
      owner_id TEXT,
      revision INTEGER,
      requested_at INTEGER
    );
    CREATE TABLE account_profile_avatar_sync (
      id TEXT PRIMARY KEY,
      owner_id TEXT,
      pending INTEGER,
      pending_revision INTEGER,
      last_synced_at INTEGER,
      last_aligned_at INTEGER
    );
  `);
  return db;
}

function readerFor(db: Database.Database) {
  return {
    async get<R>(sql: string, parameters?: unknown[]): Promise<R> {
      const row = db.prepare(sql).get(...((parameters ?? []) as never[]));
      if (row === undefined) throw new Error('SQLITE_ROW_NOT_FOUND');
      return row as R;
    },
  };
}

describe('countPendingSyncChanges', () => {
  it('is zero when every debt table is empty', async () => {
    const db = createDebtDatabase();
    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(0);
    db.close();
  });

  it('counts the profile-sync outbox even when the CRUD queue is empty', async () => {
    const db = createDebtDatabase();
    db.prepare(
      `INSERT INTO account_profile_sync_outbox (id, owner_id, revision, requested_at)
       VALUES ('current', 'cloud-1', 1, 1)`,
    ).run();

    // Old implementation only read ps_crud, so an offline nickname/bio edit
    // reported zero and the Profile was deleted without uploading it.
    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(1);
    db.close();
  });

  it('counts an unsynced avatar even when the CRUD queue and outbox are empty', async () => {
    const db = createDebtDatabase();
    db.prepare(
      `INSERT INTO account_profile_avatar_sync
         (id, owner_id, pending, pending_revision, last_synced_at, last_aligned_at)
       VALUES ('current', 'cloud-1', 1, 1, NULL, NULL)`,
    ).run();

    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(1);

    db.prepare(`UPDATE account_profile_avatar_sync SET pending = 0 WHERE id = 'current'`).run();
    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(0);
    db.close();
  });

  it('adds every debt source and still ignores non-syncable CRUD rows', async () => {
    const db = createDebtDatabase();
    db.prepare('INSERT INTO ps_crud (data) VALUES (?)').run(
      JSON.stringify({ type: 'goals', op: 'PUT', id: 'goal-1' }),
    );
    db.prepare('INSERT INTO ps_crud (data) VALUES (?)').run(
      JSON.stringify({ type: 'accounts', op: 'PUT', id: 'account-1' }),
    );
    db.prepare(
      `INSERT INTO account_profile_sync_outbox (id, owner_id, revision, requested_at)
       VALUES ('current', 'cloud-1', 2, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO account_profile_avatar_sync
         (id, owner_id, pending, pending_revision, last_synced_at, last_aligned_at)
       VALUES ('current', 'cloud-1', 1, 1, NULL, NULL)`,
    ).run();

    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(3);
    db.close();
  });

  it('reads a pre-upgrade Profile database without the new tables as having no debt', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT)');
    db.prepare('INSERT INTO ps_crud (data) VALUES (?)').run(
      JSON.stringify({ type: 'goals', op: 'PUT', id: 'goal-1' }),
    );

    await expect(countPendingSyncChanges(readerFor(db))).resolves.toBe(1);
    db.close();
  });
});
