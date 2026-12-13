import type { AbstractPowerSyncDatabase } from '@powersync/common';
import { isDeepStrictEqual } from 'node:util';
import {
  createDefaultPreferenceNamespace,
  parsePreferenceNamespace,
  parsePreferenceNamespacePayload,
  type PreferenceNamespace,
} from '@memoflow/setting-contracts';
import type { SerializedCrudOperation } from './powersync-crud';

/**
 * Resolution for the server's preference revision conflict (409
 * `preference_revision_conflict` / `revision_conflict`).
 *
 * The queued preference PATCH was based on an older revision than the server
 * currently holds. Retrying it can never succeed, so the stale edit chain is
 * journalled, the local intent is rebased onto the server's latest namespace
 * payload, and the queued head is rewritten in place to one PATCH based on that
 * latest revision. A later local edit to the same namespace is collapsed into
 * the same intent instead of being dropped: the local row already holds the
 * final payload. Other queued rows keep their own operations and transaction
 * boundaries and continue uploading.
 */

interface PreferenceRevisionConflict {
  readonly identityId: string;
  readonly namespace: PreferenceNamespace;
  readonly expectedRevision: number;
  readonly canonicalId: string;
  readonly latestRevision: number;
  readonly latestPreferences: Record<string, unknown>;
}

interface QueueRow {
  id: number;
  tx_id: number | null;
  data: string;
}

interface LocalRow {
  id: string;
  data: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, minimum: number): number | null {
  return Number.isSafeInteger(value) && (value as number) >= minimum ? (value as number) : null;
}

function payload(
  namespace: PreferenceNamespace,
  value: unknown,
): Record<string, unknown> | null {
  try {
    const decoded = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    return parsePreferenceNamespacePayload(namespace, decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readConflict(body: unknown): PreferenceRevisionConflict | null {
  if (!record(body) || body.ok !== false || body.code !== 409 || !record(body.error)) return null;
  if (body.error.code !== 'CONFLICT') return null;
  const context = body.error.context;
  if (
    !record(context) ||
    context.code !== 'preference_revision_conflict' ||
    context.reason !== 'revision_conflict'
  )
    return null;

  const identityId = context.identityId;
  const canonicalId = context.canonicalId;
  const expectedRevision = integer(context.expectedRevision, 0);
  const latest = context.latest;
  if (typeof identityId !== 'string' || !identityId) return null;
  if (typeof canonicalId !== 'string' || !canonicalId) return null;
  if (expectedRevision === null) return null;
  if (!record(latest) || latest.namespace !== context.namespace) return null;
  const latestRevision = integer(latest.revision, expectedRevision + 1);
  if (latestRevision === null) return null;

  let namespace: PreferenceNamespace;
  let latestPreferences: Record<string, unknown> | null;
  try {
    namespace = parsePreferenceNamespace(String(context.namespace));
    latestPreferences = payload(namespace, latest.preferences);
  } catch {
    return null;
  }
  if (!latestPreferences) return null;

  return {
    identityId,
    namespace,
    expectedRevision,
    canonicalId,
    latestRevision,
    latestPreferences,
  };
}

function findHeadOperation(
  ops: SerializedCrudOperation[],
  conflict: PreferenceRevisionConflict,
): SerializedCrudOperation | null {
  if (conflict.expectedRevision === 0) {
    // A concurrent first edit uploads a local PUT (revision 1) under a new ID.
    return (
      ops.find((op) => {
        if (
          op.type !== 'user_preference_records' ||
          op.op !== 'PUT' ||
          !record(op.data) ||
          op.data.revision !== 1 ||
          op.data.namespace !== conflict.namespace
        )
          return false;
        return (
          op.data.identity_id === undefined || op.data.identity_id === conflict.identityId
        );
      }) ?? null
    );
  }
  return (
    ops.find((op) => {
      if (
        op.type !== 'user_preference_records' ||
        op.op !== 'PATCH' ||
        op.id !== conflict.canonicalId ||
        !record(op.data)
      )
        return false;
      if (op.data.revision !== conflict.expectedRevision + 1) return false;
      if (op.data.identity_id !== undefined && op.data.identity_id !== conflict.identityId)
        return false;
      if (op.data.namespace !== undefined && op.data.namespace !== conflict.namespace)
        return false;
      return true;
    }) ?? null
  );
}

/**
 * Returns the converged revision, or `null` when the response is not an
 * authorised preference revision conflict for the queued batch. A `null`
 * result leaves every row and queue entry untouched.
 */
export async function resolvePreferenceRevisionConflict(
  database: Pick<AbstractPowerSyncDatabase, 'writeTransaction'>,
  ops: SerializedCrudOperation[],
  body: unknown,
): Promise<{
  namespace: PreferenceNamespace;
  expectedRevision: number;
  latestRevision: number;
  convergedRevision: number;
} | null> {
  const conflict = readConflict(body);
  if (!conflict) return null;
  const headOp = findHeadOperation(ops, conflict);
  if (!headOp || !Number.isSafeInteger(headOp.op_id)) return null;

  const resolved = await database.writeTransaction(async (tx) => {
    const rowId = conflict.expectedRevision === 0 ? headOp.id : conflict.canonicalId;
    const headOpType = conflict.expectedRevision === 0 ? 'PUT' : 'PATCH';
    const head = await tx.getOptional<QueueRow>(
      'SELECT id, tx_id, data FROM ps_crud WHERE id = ?',
      [headOp.op_id],
    );
    if (!head || head.tx_id !== (headOp.tx_id ?? null)) return null;
    const original: unknown = JSON.parse(head.data);
    if (
      !record(original) ||
      original.id !== rowId ||
      original.op !== headOpType ||
      original.type !== 'user_preference_records' ||
      !isDeepStrictEqual(original.data, headOp.data)
    )
      return null;

    const local = await tx.getOptional<LocalRow>(
      'SELECT id, data FROM ps_data__user_preference_records WHERE id = ?',
      [rowId],
    );
    if (!local) return null;
    const localData: unknown = JSON.parse(local.data);
    if (
      !record(localData) ||
      localData.identity_id !== conflict.identityId ||
      localData.namespace !== conflict.namespace
    )
      return null;
    const localRevision = integer(localData.revision, 1);
    const localPayload = payload(conflict.namespace, localData.payload);
    if (localRevision === null || !localPayload) return null;

    const queued = await tx.getAll<QueueRow>(
      `SELECT id, tx_id, data FROM ps_crud
       WHERE json_extract(data, '$.type') = 'user_preference_records'
         AND json_extract(data, '$.id') = ?
       ORDER BY id`,
      [rowId],
    );
    if (queued.length === 0 || queued[0]!.id !== head.id) return null;

    const entries: Record<string, unknown>[] = [];
    for (const row of queued) {
      const entry: unknown = JSON.parse(row.data);
      if (!record(entry)) return null;
      entries.push(entry);
    }

    let previousRevision = conflict.expectedRevision;
    let previousPayload: Record<string, unknown> | null = null;
    for (const [index, entry] of entries.entries()) {
      if (entry.type !== 'user_preference_records' || entry.id !== rowId) return null;
      const expectedOp = index === 0 && conflict.expectedRevision === 0 ? 'PUT' : 'PATCH';
      if (entry.op !== expectedOp) return null;
      const data = entry.data;
      if (!record(data)) return null;
      const revision = integer(data.revision, 1);
      if (revision !== previousRevision + 1) return null;
      if (data.identity_id !== undefined && data.identity_id !== conflict.identityId) return null;
      if (data.namespace !== undefined && data.namespace !== conflict.namespace) return null;

      const nextPayload = payload(conflict.namespace, data.payload);
      if (!nextPayload) return null;
      if (entry.op === 'PUT') {
        if (
          data.identity_id !== conflict.identityId ||
          data.namespace !== conflict.namespace
        )
          return null;
        previousPayload = nextPayload;
        previousRevision = revision;
        continue;
      }

      const old = entry.old;
      if (!record(old)) return null;
      if (
        old.identity_id !== conflict.identityId ||
        old.namespace !== conflict.namespace ||
        old.revision !== previousRevision
      )
        return null;
      const basePayload = payload(conflict.namespace, old.payload);
      if (!basePayload) return null;
      if (index > 0 && !isDeepStrictEqual(basePayload, previousPayload)) return null;
      previousPayload = nextPayload;
      previousRevision = revision;
    }

    if (
      localRevision !== previousRevision ||
      !previousPayload ||
      !isDeepStrictEqual(localPayload, previousPayload)
    )
      return null;

    // Replay only the fields the user actually changed against the local base.
    // Fields the other writer changed remain on the latest server baseline.
    const firstEntry = entries[0]!;
    const basePayload =
      conflict.expectedRevision === 0
        ? (parsePreferenceNamespacePayload(
            conflict.namespace,
            createDefaultPreferenceNamespace(conflict.namespace),
          ) as Record<string, unknown>)
        : payload(conflict.namespace, (firstEntry.old as Record<string, unknown>).payload);
    if (!basePayload) return null;
    const intent = Object.fromEntries(
      Object.keys(localPayload)
        .filter((key) => !isDeepStrictEqual(localPayload[key], basePayload[key]))
        .map((key) => [key, localPayload[key]]),
    );
    const converged = parsePreferenceNamespacePayload(conflict.namespace, {
      ...conflict.latestPreferences,
      ...intent,
    }) as Record<string, unknown>;
    const convergedRevision = conflict.latestRevision + 1;
    const now = new Date().toISOString();

    await tx.execute(`CREATE TABLE IF NOT EXISTS desktop_preference_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id TEXT NOT NULL,
      namespace TEXT NOT NULL,
      row_id TEXT NOT NULL,
      expected_revision INTEGER NOT NULL,
      latest_revision INTEGER NOT NULL,
      reason TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    await tx.execute(
      `INSERT INTO desktop_preference_conflicts
        (identity_id, namespace, row_id, expected_revision, latest_revision, reason, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conflict.identityId,
        conflict.namespace,
        rowId,
        conflict.expectedRevision,
        conflict.latestRevision,
        'revision_conflict',
        JSON.stringify({
          canonicalId: conflict.canonicalId,
          queued: entries,
          basePayload,
          convergedPayload: converged,
          latest: {
            revision: conflict.latestRevision,
            preferences: conflict.latestPreferences,
          },
        }),
        now,
      ],
    );

    // Rewrite the stuck head in place so it keeps its queue order and tx_id.
    // A local PUT is converted to a PATCH on the canonical row; later PATCHes
    // for this namespace are superseded by the converged final intent (the
    // local row already holds it) and are dropped after journaling.
    await tx.execute('UPDATE ps_crud SET data = ? WHERE id = ?', [
      JSON.stringify({
        ...original,
        id: conflict.canonicalId,
        op: 'PATCH',
        data: {
          payload: JSON.stringify(converged),
          revision: convergedRevision,
          updated_at: now,
        },
        old: {
          ...(record(original.old) ? original.old : {}),
          identity_id: conflict.identityId,
          namespace: conflict.namespace,
          payload: JSON.stringify(conflict.latestPreferences),
          revision: conflict.latestRevision,
          updated_at: now,
        },
      }),
      head.id,
    ]);
    await tx.execute(
      `DELETE FROM ps_crud
       WHERE json_extract(data, '$.type') = 'user_preference_records'
         AND json_extract(data, '$.id') = ?
         AND id > ?`,
      [rowId, head.id],
    );

    if (rowId === conflict.canonicalId) {
      await tx.execute('UPDATE ps_data__user_preference_records SET data = ? WHERE id = ?', [
        JSON.stringify({
          ...localData,
          payload: JSON.stringify(converged),
          revision: convergedRevision,
          updated_at: now,
        }),
        rowId,
      ]);
      return true;
    }

    // Concurrent first edits use different row IDs. Keep the canonical row,
    // drop the local duplicate, and let the rewritten head update the winner.
    const canonicalLocal = await tx.getOptional<LocalRow>(
      'SELECT id, data FROM ps_data__user_preference_records WHERE id = ?',
      [conflict.canonicalId],
    );
    let canonicalData: Record<string, unknown> | null = null;
    if (canonicalLocal) {
      const value: unknown = JSON.parse(canonicalLocal.data);
      if (
        !record(value) ||
        value.identity_id !== conflict.identityId ||
        value.namespace !== conflict.namespace
      )
        return null;
      canonicalData = value;
    }
    const canonicalQueued = await tx.getOptional<{ id: number }>(
      `SELECT id FROM ps_crud WHERE json_extract(data, '$.type') = 'user_preference_records'
       AND json_extract(data, '$.id') = ? AND id <> ? LIMIT 1`,
      [conflict.canonicalId, head.id],
    );
    if (canonicalQueued) return null;
    const siblings = await tx.getAll<{ id: string }>(
      'SELECT id FROM user_preference_records WHERE identity_id = ? AND namespace = ?',
      [conflict.identityId, conflict.namespace],
    );
    if (siblings.some((row) => row.id !== rowId && row.id !== conflict.canonicalId)) return null;

    await tx.execute(
      `INSERT INTO ps_data__user_preference_records(id, data) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [
        conflict.canonicalId,
        JSON.stringify({
          ...(canonicalData ?? localData),
          identity_id: conflict.identityId,
          namespace: conflict.namespace,
          payload: JSON.stringify(converged),
          revision: convergedRevision,
          updated_at: now,
        }),
      ],
    );
    await tx.execute('DELETE FROM ps_data__user_preference_records WHERE id = ?', [rowId]);
    await tx.execute(
      `INSERT OR IGNORE INTO ps_updated_rows(row_type, row_id)
       VALUES ('user_preference_records', ?)`,
      [conflict.canonicalId],
    );
    await tx.execute(
      `DELETE FROM ps_updated_rows
       WHERE row_type = 'user_preference_records' AND row_id = ?`,
      [rowId],
    );
    return true;
  });

  if (!resolved) return null;
  return {
    namespace: conflict.namespace,
    expectedRevision: conflict.expectedRevision,
    latestRevision: conflict.latestRevision,
    convergedRevision: conflict.latestRevision + 1,
  };
}
