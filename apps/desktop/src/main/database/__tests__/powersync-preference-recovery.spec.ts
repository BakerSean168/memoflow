import { acceptedUpload } from '../../../../test-support/crud-upload-receipt';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { PowerSyncDatabase } from '@powersync/node';
import { Schema, Table, column } from '@powersync/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopPowerSyncConnector } from '../powersync';
import { recoverPreferenceCanonicalId } from '../powersync-preference-recovery';
import { resolvePreferenceRevisionConflict } from '../powersync-preference-revision-conflict';
import { serializeCrudTransaction } from '../powersync-crud';

vi.mock('../../utils/api-config', () => ({ getApiBaseUrl: () => 'http://test.invalid' }));
const regional = {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'medium',
  timeStyle: '24h',
  weekStartsOn: 1,
};
const edited = { ...regional, timeZone: 'Asia/Tokyo' };
const conflict = (overrides: Record<string, unknown> = {}) => ({
  ok: false,
  code: 409,
  error: {
    code: 'CONFLICT',
    context: {
      code: 'preference_revision_conflict',
      reason: 'canonical_id_mismatch',
      identityId: 'owner',
      namespace: 'regional',
      expectedRevision: 0,
      canonicalId: 'canonical',
      latest: { namespace: 'regional', revision: 1, preferences: regional },
      ...overrides,
    },
  },
});
const revisionConflict = (overrides: Record<string, unknown> = {}) => ({
  ok: false,
  code: 409,
  error: {
    code: 'CONFLICT',
    context: {
      code: 'preference_revision_conflict',
      reason: 'revision_conflict',
      identityId: 'owner',
      namespace: 'regional',
      expectedRevision: 1,
      canonicalId: 'pref-1',
      latest: {
        namespace: 'regional',
        revision: 2,
        preferences: { ...regional, dateStyle: 'long' },
      },
      ...overrides,
    },
  },
});
const schema = new Schema({
  user_preference_records: new Table(
    {
      identity_id: column.text,
      namespace: column.text,
      payload: column.text,
      revision: column.integer,
      created_at: column.text,
      updated_at: column.text,
    },
    // Revision convergence rebuilds local intent from the pre-edit payload, so
    // the queue must carry previous values for preference rows.
    { trackPrevious: true },
  ),
  routine_definitions: new Table({ identity_id: column.text, name: column.text }),
});

describe('old preference ID recovery with the real Node SDK queue', () => {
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
    await db.execute(
      `INSERT INTO user_preference_records
      (id, identity_id, namespace, payload, revision, created_at, updated_at)
      VALUES ('old', 'owner', 'regional', ?, 1, '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z')`,
      [JSON.stringify(regional)],
    );
    await db.execute(
      `INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'offline routine')`,
    );
    await db.execute(
      `UPDATE user_preference_records SET payload = ?, revision = 2 WHERE id = 'old'`,
      [JSON.stringify(edited)],
    );
  };
  beforeEach(async () => {
    root = await mkdtemp(`${tmpdir()}/preference-recovery-567-`);
    db = open();
    await db.waitForReady();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('migrates the old head and subsequent offline edits, then uploads all transactions in order', async () => {
    await seed();
    const before = await db.getAll<{ id: number; tx_id: number }>(
      'SELECT id, tx_id FROM ps_crud ORDER BY id',
    );
    /** Per upload request: the row ids of each transaction, in queue order. */
    const requestBatches: string[][] = [];
    let serverRevision = 1;
    let serverPayload = regional;
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      // One upload request now carries every queued local transaction, grouped.
      const grouped = (
        JSON.parse(String(init.body)) as {
          transactions: { ops: ReturnType<typeof serializeCrudTransaction> }[];
        }
      ).transactions.map((transaction) => transaction.ops);
      requestBatches.push(grouped.map((ops) => ops.map((op) => op.id).join('+')));
      const ops = grouped.flat();
      if (grouped[0]![0]!.id === 'old') {
        expect(grouped).toHaveLength(3);
        expect(await db.getAll('SELECT id, tx_id FROM ps_crud ORDER BY id')).toEqual(before);
        return Response.json(conflict(), { status: 409 });
      }
      // No CRUD was acknowledged by migration, and the offline edit is already
      // visible under the canonical ID before the first successful upload.
      if (requestBatches.length === 2) {
        expect(await db.getAll('SELECT id, tx_id FROM ps_crud ORDER BY id')).toEqual(before);
        const rows = await db.getAll<{ id: string; payload: string; revision: number }>(
          'SELECT id, payload, revision FROM user_preference_records',
        );
        expect(rows).toEqual([{ id: 'canonical', payload: JSON.stringify(edited), revision: 2 }]);
        const journal = await db.get<{ receipt: string }>(
          'SELECT receipt FROM desktop_preference_id_migrations',
        );
        expect(JSON.parse(journal.receipt).queued).toHaveLength(2);
      }
      for (const op of ops) {
        if (op.type === 'user_preference_records') {
          expect(op.id).toBe('canonical');
          if (op.op === 'PATCH') {
            const data = op.data as { payload: string; revision: number };
            expect(data.revision).toBe(serverRevision + 1);
            serverRevision = data.revision;
            serverPayload = JSON.parse(data.payload);
          }
        }
      }
      return acceptedUpload(init);
    });
    vi.stubGlobal('fetch', fetcher);
    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Whole transactions stay grouped and ordered across the batched retry: the
    // preference ID migration rewrites IDs only, never the upload boundaries.
    expect(requestBatches).toEqual([
      ['old', 'routine-1', 'old'],
      ['canonical', 'routine-1', 'canonical'],
    ]);
    expect(serverPayload).toEqual(edited);
    expect(serverRevision).toBe(2);
    expect(await db.getNextCrudTransaction()).toBeNull();
    expect(
      await db.getAll('SELECT row_id FROM ps_updated_rows WHERE row_type = ?', [
        'user_preference_records',
      ]),
    ).toEqual([{ row_id: 'canonical' }]);
  });

  it('converges a real preference revision conflict onto the latest server baseline and drains the queue', async () => {
    await db.execute('INSERT INTO ps_data__user_preference_records(id, data) VALUES (?, ?)', [
      'pref-1',
      JSON.stringify({
        identity_id: 'owner',
        namespace: 'regional',
        payload: JSON.stringify(regional),
        revision: 1,
        created_at: '2026-10-20T00:00:00Z',
        updated_at: '2026-10-20T00:00:00Z',
      }),
    ]);
    const localTime = { ...regional, timeZone: 'Asia/Tokyo' };
    const localFinal = { ...localTime, timeStyle: '12h' };
    await db.execute(
      'UPDATE user_preference_records SET payload = ?, revision = 2, updated_at = ? WHERE id = ?',
      [JSON.stringify(localTime), '2026-10-20T00:01:00Z', 'pref-1'],
    );
    await db.execute(
      'UPDATE user_preference_records SET payload = ?, revision = 3, updated_at = ? WHERE id = ?',
      [JSON.stringify(localFinal), '2026-10-20T00:02:00Z', 'pref-1'],
    );
    await db.execute(
      "INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'offline routine')",
    );
    const serverLatest = { ...regional, dateStyle: 'long' };
    const converged = { ...serverLatest, timeZone: 'Asia/Tokyo', timeStyle: '12h' };
    const uploaded: Array<{ id: string; op: string; revision?: number; payload?: unknown }> = [];
    let requests = 0;
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      requests += 1;
      const grouped = (
        JSON.parse(String(init.body)) as {
          transactions: { ops: ReturnType<typeof serializeCrudTransaction> }[];
        }
      ).transactions.map((transaction) => transaction.ops);
      if (requests === 1) {
        // The two local preference edits are still queued behind each other and
        // the stuck PATCH is the head of the preference chain.
        expect(grouped.flat().filter((op) => op.type === 'user_preference_records')).toHaveLength(
          2,
        );
        return Response.json(revisionConflict(), { status: 409 });
      }
      for (const op of grouped.flat()) {
        if (op.type !== 'user_preference_records') continue;
        const data = op.data as { revision?: number; payload?: unknown };
        uploaded.push({ id: op.id, op: op.op, revision: data.revision, payload: data.payload });
      }
      return acceptedUpload(init);
    });
    vi.stubGlobal('fetch', fetcher);

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(fetcher).toHaveBeenCalledTimes(2);
    // The stale intermediate edit is superseded by the converged local intent;
    // only one preference PATCH based on the latest server revision is uploaded.
    expect(uploaded).toEqual([
      {
        id: 'pref-1',
        op: 'PATCH',
        revision: 3,
        payload: JSON.stringify(converged),
      },
    ]);
    expect(await db.getNextCrudTransaction()).toBeNull();
    expect(await db.getAll('SELECT id, payload, revision FROM user_preference_records')).toEqual([
      { id: 'pref-1', payload: JSON.stringify(converged), revision: 3 },
    ]);
    const audit = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_preference_conflicts',
    );
    expect(JSON.parse(audit.payload)).toMatchObject({
      basePayload: regional,
      convergedPayload: converged,
      latest: { revision: 2, preferences: serverLatest },
    });
  });

  it('converges a concurrent first edit onto the canonical row without losing local intent', async () => {
    const localFirst = { ...regional, timeZone: 'Asia/Tokyo' };
    const localFinal = { ...localFirst, timeStyle: '12h' };
    await db.execute(
      `INSERT INTO user_preference_records
       (id, identity_id, namespace, payload, revision, created_at, updated_at)
       VALUES ('local', 'owner', 'regional', ?, 1, '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z')`,
      [JSON.stringify(localFirst)],
    );
    await db.execute(
      'UPDATE user_preference_records SET payload = ?, revision = 2, updated_at = ? WHERE id = ?',
      [JSON.stringify(localFinal), '2026-10-20T00:01:00Z', 'local'],
    );
    const canonicalLatest = { ...regional, dateStyle: 'long' };
    const converged = { ...canonicalLatest, timeZone: 'Asia/Tokyo', timeStyle: '12h' };
    const uploaded: Array<{ id: string; op: string; revision?: number; payload?: unknown }> = [];
    let requests = 0;
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      requests += 1;
      const grouped = (
        JSON.parse(String(init.body)) as {
          transactions: { ops: ReturnType<typeof serializeCrudTransaction> }[];
        }
      ).transactions.map((transaction) => transaction.ops);
      if (requests === 1) {
        expect(grouped.flat().filter((op) => op.type === 'user_preference_records')).toHaveLength(
          2,
        );
        return Response.json(
          {
            ok: false,
            code: 409,
            error: {
              code: 'CONFLICT',
              context: {
                code: 'preference_revision_conflict',
                reason: 'revision_conflict',
                identityId: 'owner',
                namespace: 'regional',
                expectedRevision: 0,
                canonicalId: 'pref-1',
                latest: {
                  namespace: 'regional',
                  revision: 1,
                  preferences: canonicalLatest,
                },
              },
            },
          },
          { status: 409 },
        );
      }
      for (const op of grouped.flat()) {
        if (op.type !== 'user_preference_records') continue;
        const data = op.data as { revision?: number; payload?: unknown };
        uploaded.push({ id: op.id, op: op.op, revision: data.revision, payload: data.payload });
      }
      return acceptedUpload(init);
    });
    vi.stubGlobal('fetch', fetcher);

    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(uploaded).toEqual([
      {
        id: 'pref-1',
        op: 'PATCH',
        revision: 2,
        payload: JSON.stringify(converged),
      },
    ]);
    expect(await db.getNextCrudTransaction()).toBeNull();
    expect(await db.getAll('SELECT id, payload, revision FROM user_preference_records')).toEqual([
      { id: 'pref-1', payload: JSON.stringify(converged), revision: 2 },
    ]);
    const audit = await db.get<{ payload: string }>(
      'SELECT payload FROM desktop_preference_conflicts',
    );
    expect(JSON.parse(audit.payload)).toMatchObject({
      canonicalId: 'pref-1',
      convergedPayload: converged,
    });
  });

  it('does not replay the same stale proof after the head has been rebased', async () => {
    await db.execute('INSERT INTO ps_data__user_preference_records(id, data) VALUES (?, ?)', [
      'pref-1',
      JSON.stringify({
        identity_id: 'owner',
        namespace: 'regional',
        payload: JSON.stringify(regional),
        revision: 1,
        created_at: '2026-10-20T00:00:00Z',
        updated_at: '2026-10-20T00:00:00Z',
      }),
    ]);
    await db.execute(
      'UPDATE user_preference_records SET payload = ?, revision = 2, updated_at = ? WHERE id = ?',
      [JSON.stringify({ ...regional, timeZone: 'Asia/Tokyo' }), '2026-10-20T00:01:00Z', 'pref-1'],
    );
    expect(
      await resolvePreferenceRevisionConflict(db, await headOps(), revisionConflict()),
    ).toMatchObject({ convergedRevision: 3 });
    const rebased = await headOps();
    expect(rebased[0]).toMatchObject({ op: 'PATCH', data: { revision: 3 } });
    const before = await db.getAll('SELECT id, data FROM ps_crud ORDER BY id');

    expect(await resolvePreferenceRevisionConflict(db, rebased, revisionConflict())).toBeNull();
    expect(await db.getAll('SELECT id, data FROM ps_crud ORDER BY id')).toEqual(before);
  });

  it('persists the migration across restart before retry and never completes a 409', async () => {
    await seed();
    const ops = await headOps();
    expect(await recoverPreferenceCanonicalId(db, ops, conflict())).toBe(true);
    expect((await headOps())[0]!.id).toBe('canonical');
    await db.close();
    db = open();
    await db.waitForReady();
    expect((await headOps())[0]!.id).toBe('canonical');
    expect(await db.getAll('SELECT id FROM ps_crud')).toHaveLength(3);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(conflict({ reason: 'revision_conflict' }), { status: 409 })),
    );
    await expect(
      new DesktopPowerSyncConnector(
        { getAccessToken: async () => 'test' },
        new AbortController().signal,
      ).uploadData(db),
    ).rejects.toThrow(/queued edits retained/);
    // The stale 409 was converged once; replaying the same proof cannot rewrite
    // the head again, so the converged PATCH and the unrelated queued row stay.
    expect(await db.getAll('SELECT id FROM ps_crud')).toHaveLength(2);
    expect((await headOps())[0]).toMatchObject({
      id: 'canonical',
      op: 'PATCH',
      data: { revision: 2 },
    });
    expect(await db.getAll('SELECT id, payload FROM user_preference_records')).toEqual([
      { id: 'canonical', payload: JSON.stringify(edited) },
    ]);
    // A new upload attempt resumes the already migrated queue, without needing
    // another migration or the old 409 response to survive in memory.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => acceptedUpload(init)),
    );
    await new DesktopPowerSyncConnector(
      { getAccessToken: async () => 'test' },
      new AbortController().signal,
    ).uploadData(db);
    expect(await db.getNextCrudTransaction()).toBeNull();
    expect(await db.getAll('SELECT id, payload FROM user_preference_records')).toEqual([
      { id: 'canonical', payload: JSON.stringify(edited) },
    ]);
  });

  it.each([
    { identityId: 'foreign' },
    { identityId: undefined },
    { reason: 'revision_conflict' },
    { latest: { namespace: 'regional', revision: 1, preferences: edited } },
    { canonicalId: 'old' },
  ])(
    'keeps all original rows and queue entries when authority proof fails: %j',
    async (overrides) => {
      await seed();
      const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
      expect(await recoverPreferenceCanonicalId(db, await headOps(), conflict(overrides))).toBe(
        false,
      );
      expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
      expect(await db.getAll('SELECT id FROM user_preference_records')).toEqual([{ id: 'old' }]);
    },
  );

  it('rolls back row, queue and receipt together on a mid-migration failure, then retries safely', async () => {
    await seed();
    const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    const originalOps = await headOps();
    const dirty = await db.getAll('SELECT * FROM ps_updated_rows');
    await db.execute(`CREATE TRIGGER fail_preference_migration BEFORE UPDATE OF data ON ps_crud
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    await expect(recoverPreferenceCanonicalId(db, await headOps(), conflict())).rejects.toThrow(
      /injected failure/,
    );
    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
    expect(await db.getAll('SELECT * FROM ps_updated_rows')).toEqual(dirty);
    expect(await db.getAll('SELECT id FROM user_preference_records')).toEqual([{ id: 'old' }]);
    expect(
      await db.getAll(
        "SELECT name FROM sqlite_master WHERE name = 'desktop_preference_id_migrations'",
      ),
    ).toEqual([]);
    await db.execute('DROP TRIGGER fail_preference_migration');
    expect(await recoverPreferenceCanonicalId(db, await headOps(), conflict())).toBe(true);
    const migrated = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    // Replaying stale proof cannot mutate or duplicate the already migrated chain.
    expect(await recoverPreferenceCanonicalId(db, originalOps, conflict())).toBe(false);
    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(migrated);
  });

  it('merges an already downloaded canonical row without losing the old-ID edits', async () => {
    await seed();
    await db.execute('INSERT INTO ps_data__user_preference_records(id, data) VALUES (?, ?)', [
      'canonical',
      JSON.stringify({
        identity_id: 'owner',
        namespace: 'regional',
        payload: JSON.stringify(regional),
        revision: 1,
      }),
    ]);
    expect(await recoverPreferenceCanonicalId(db, await headOps(), conflict())).toBe(true);
    expect(await db.getAll('SELECT id, payload, revision FROM user_preference_records')).toEqual([
      { id: 'canonical', payload: JSON.stringify(edited), revision: 2 },
    ]);
  });

  it('preserves mixed-transaction operation boundaries while rewriting only preference IDs', async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute(
        "INSERT INTO user_preference_records(id, identity_id, namespace, payload, revision) VALUES ('old', 'owner', 'regional', ?, 1)",
        [JSON.stringify(regional)],
      );
      await tx.execute(
        "INSERT INTO routine_definitions(id, identity_id, name) VALUES ('routine-1', 'owner', 'mixed transaction')",
      );
      await tx.execute(
        "UPDATE user_preference_records SET payload = ?, revision = 2 WHERE id = 'old'",
        [JSON.stringify(edited)],
      );
    });
    const before = await headOps();
    expect(before).toHaveLength(3);
    expect(await recoverPreferenceCanonicalId(db, before, conflict())).toBe(true);
    expect(await headOps()).toEqual(
      before.map((op) => (op.type === 'user_preference_records' ? { ...op, id: 'canonical' } : op)),
    );
  });

  it('preflights the entire offline edit chain before mutation', async () => {
    await seed();
    await db.execute(`UPDATE user_preference_records SET revision = 9 WHERE id = 'old'`);
    const before = await db.getAll('SELECT * FROM ps_crud ORDER BY id');
    expect(await recoverPreferenceCanonicalId(db, await headOps(), conflict())).toBe(false);
    expect(await db.getAll('SELECT * FROM ps_crud ORDER BY id')).toEqual(before);
    expect(await db.getAll('SELECT id FROM user_preference_records')).toEqual([{ id: 'old' }]);
  });

  it('does not adopt a foreign-owned canonical ID', async () => {
    await seed();
    await db.execute(
      `INSERT INTO user_preference_records(id, identity_id, namespace, payload, revision)
      VALUES ('canonical', 'foreign', 'regional', ?, 1)`,
      [JSON.stringify(regional)],
    );
    expect(await recoverPreferenceCanonicalId(db, await headOps(), conflict())).toBe(false);
    expect(await db.getAll('SELECT id FROM ps_crud')).toHaveLength(4);
    expect(await db.getAll('SELECT id FROM user_preference_records ORDER BY id')).toEqual([
      { id: 'canonical' },
      { id: 'old' },
    ]);
  });
});
