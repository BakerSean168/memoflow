import type { AbstractPowerSyncDatabase, Transaction } from '@powersync/common';
import { isDeepStrictEqual } from 'node:util';
import { POWERSYNC_VERSION_GUARDED_TABLES } from '@memoflow/powersync-schema';
import type { SerializedCrudOperation } from './powersync-crud';
import { appendSyncRejection } from './powersync-rejection-journal';

/**
 * Resolution for the server's ADR-125 row-version conflict (409
 * `row_version_conflict`) on the uplink of a version-guarded table.
 *
 * The server rejected every queued op for the row because the stored revision
 * is already ahead of the local base. Retrying the rejected transaction can
 * never succeed. Aggregate commands converge as a unit to avoid orphaning
 * sibling deletes. ADR-128 occurrence transitions are independent facts:
 * reject only the conflicted transition. Journal the rejected
 * payloads durably, and let the pending download bring the winning server
 * revision into the local view.
 *
 * Only revisions the server has already committed are converged. A revision
 * queued after the server's stored revision is a newer local intent (for
 * example v4 after a lost 2xx for v2/v3) and stays in the queue.
 *
 * The guarded set is the shared PowerSync declaration the API guard also
 * derives from: a conflict for a table outside it is not resolvable here and
 * must stay queued instead of being silently accepted.
 */
export const GUARDED_TABLES: ReadonlySet<string> = new Set(POWERSYNC_VERSION_GUARDED_TABLES);

export interface RowVersionConflict {
  readonly table: string;
  readonly rowId: string;
  readonly identityId: string;
  readonly operation: SerializedCrudOperation['op'];
  readonly incomingVersion: number | null;
  readonly currentVersion: number | null;
  readonly reason: 'stale_version' | 'row_missing';
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function versionOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function readConflict(body: unknown): RowVersionConflict | null {
  if (!record(body) || body.ok !== false || body.code !== 409 || !record(body.error)) return null;
  if (body.error.code !== 'CONFLICT') return null;
  const context = body.error.context;
  if (!record(context) || context.code !== 'row_version_conflict') return null;
  const { table, rowId, identityId, operation, incomingVersion, currentVersion, reason } = context;
  if (typeof table !== 'string' || !GUARDED_TABLES.has(table)) return null;
  if (typeof rowId !== 'string' || !rowId) return null;
  if (typeof identityId !== 'string' || !identityId) return null;
  if (operation !== 'PUT' && operation !== 'PATCH' && operation !== 'DELETE') return null;
  if (reason !== 'stale_version' && reason !== 'row_missing') return null;
  const incoming = incomingVersion === null ? null : versionOf(incomingVersion);
  const current = currentVersion === null ? null : versionOf(currentVersion);
  if (incomingVersion !== null && incoming === null) return null;
  if (currentVersion !== null && current === null) return null;
  return {
    table,
    rowId,
    identityId,
    operation,
    incomingVersion: incoming,
    currentVersion: current,
    reason,
  };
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

function queuedData(row: QueueRow): Record<string, unknown> | null {
  const value: unknown = JSON.parse(row.data);
  return record(value) ? value : null;
}

function queuedVersion(entry: Record<string, unknown>): number | null {
  const payload = entry.op === 'DELETE' ? entry.old : entry.data;
  return record(payload) ? versionOf(payload.version) : null;
}

/**
 * Returns the queue rows of the transactions this conflict may converge, or
 * `null` when the queue no longer matches the rejected request.
 *
 * Versioned conflicts converge every queued revision up to the server's stored
 * revision: those writes were either committed before a lost 2xx or are the
 * conflicting write itself. Revisions above it are later intent and stay
 * queued. Deletes, reusable business keys and auxiliary changes converge
 * exactly the rejected transaction, not a later incarnation of the row.
 */
async function convergeConflict(
  tx: Transaction,
  head: QueueRow,
  conflict: RowVersionConflict,
  batchOpIds: ReadonlySet<number>,
  batchTxIds: ReadonlySet<number>,
): Promise<QueueRow[] | null> {
  const local = await tx.getOptional<LocalRow>(
    `SELECT id, data FROM ps_data__${conflict.table} WHERE id = ?`,
    [conflict.rowId],
  );
  let localVersion: number | null = null;
  if (local) {
    const localData: unknown = JSON.parse(local.data);
    if (!record(localData) || localData.identity_id !== conflict.identityId) return null;
    localVersion = versionOf(localData.version);
  }

  // A merged occurrence is independent of other slots and definition edits
  // in the same local transaction. Retrying the surviving operations builds a
  // fresh receipt key, and the SDK's next checkpoint restores the winning row.
  if (
    conflict.table === 'task_occurrences' &&
    (conflict.operation === 'PUT' || conflict.operation === 'PATCH')
  ) {
    const entry = queuedData(head);
    if (
      !entry ||
      entry.op !== conflict.operation ||
      queuedVersion(entry) !== conflict.incomingVersion
    )
      return null;
    const owner = entry.op === 'PUT' ? entry.data : entry.old;
    if (!local && !(record(owner) && owner.identity_id === conflict.identityId)) return null;
    if (
      conflict.reason === 'row_missing'
        ? conflict.currentVersion !== null
        : conflict.currentVersion === null ||
          conflict.incomingVersion === null ||
          conflict.currentVersion < conflict.incomingVersion
    )
      return null;
    return batchOpIds.has(head.id) ? [head] : null;
  }

  const queued = await tx.getAll<QueueRow>(
    `SELECT id, tx_id, data FROM ps_crud
     WHERE json_extract(data, '$.type') = ? AND json_extract(data, '$.id') = ?
     ORDER BY id`,
    [conflict.table, conflict.rowId],
  );
  const exactTransaction =
    conflict.operation === 'DELETE' ||
    conflict.table === 'routine_profile_memberships' ||
    conflict.table === 'routine_temporary_overrides';
  // A DELETE can follow a tombstone PATCH or precede a fresh PUT reusing
  // the same business key. Those incarnations are not one version chain.
  if (queued.length === 0 || (!exactTransaction && queued[0]!.id !== head.id)) return null;

  const parsed: { row: QueueRow; entry: Record<string, unknown> }[] = [];
  for (const row of queued) {
    const entry = queuedData(row);
    if (!entry || entry.type !== conflict.table || entry.id !== conflict.rowId) return null;
    parsed.push({ row, entry });
  }

  const selectedTxIds = new Set<number>();
  const selectedRowIds = new Set<number>();
  const selectRow = (row: QueueRow): void => {
    if (row.tx_id === null) {
      // Without an explicit transaction the op is its own acknowledgement unit.
      if (batchOpIds.has(row.id)) selectedRowIds.add(row.id);
      return;
    }
    // Only transactions carried by the rejected request may be converged.
    if (batchTxIds.has(row.tx_id)) selectedTxIds.add(row.tx_id);
  };

  const headEntry = parsed[0]!.entry;
  if (exactTransaction) {
    const rejected = parsed.find(({ row }) => row.id === head.id)?.entry;
    if (
      !rejected ||
      conflict.incomingVersion === null ||
      queuedVersion(rejected) !== conflict.incomingVersion
    )
      return null;
    const owner = rejected.op === 'PUT' ? rejected.data : rejected.old;
    if (!record(owner) || owner.identity_id !== conflict.identityId) return null;
    selectRow(head);
  } else if (conflict.incomingVersion === null) {
    // A tombstone / auxiliary write has no revision to order. The transaction
    // the server rejected is the unit that can never be retried successfully.
    selectRow(head);
  } else {
    if (queuedVersion(headEntry) !== conflict.incomingVersion) return null;
    let previous = conflict.incomingVersion;
    let sawVersion = false;
    for (const { row, entry } of parsed) {
      if (entry.op !== 'PUT' && entry.op !== 'PATCH') continue;
      const version = queuedVersion(entry);
      if (version === null) continue;
      if (!sawVersion) {
        if (version !== conflict.incomingVersion) return null;
        sawVersion = true;
      } else if (version <= previous) {
        return null;
      }
      previous = version;
      if (version <= (conflict.currentVersion ?? conflict.incomingVersion)) selectRow(row);
    }
    if (!sawVersion) return null;
    // The local row must hold the newest queued revision, otherwise the queue
    // does not describe the whole edit chain and convergence is unsafe.
    if (local && localVersion !== previous) return null;
  }

  if (selectedTxIds.size === 0 && selectedRowIds.size === 0) return null;
  const removed = new Map<number, QueueRow>();
  if (selectedTxIds.size > 0) {
    const txIds = [...selectedTxIds];
    const placeholders = txIds.map(() => '?').join(', ');
    for (const row of await tx.getAll<QueueRow>(
      `SELECT id, tx_id, data FROM ps_crud WHERE tx_id IN (${placeholders}) ORDER BY id`,
      txIds,
    )) {
      removed.set(row.id, row);
    }
  }
  if (selectedRowIds.size > 0) {
    const rowIds = [...selectedRowIds];
    const placeholders = rowIds.map(() => '?').join(', ');
    for (const row of await tx.getAll<QueueRow>(
      `SELECT id, tx_id, data FROM ps_crud WHERE id IN (${placeholders}) ORDER BY id`,
      rowIds,
    )) {
      removed.set(row.id, row);
    }
  }
  const rows = [...removed.values()].sort((left, right) => left.id - right.id);
  return rows.some((row) => row.id === head.id) ? rows : null;
}

/**
 * Returns the resolved conflict, or `null` when the response is not an
 * authorised row-version conflict for the queued batch. A `null` result leaves
 * the queue untouched so the connector keeps the existing retry behaviour.
 */
export async function resolveRowVersionConflict(
  database: Pick<AbstractPowerSyncDatabase, 'writeTransaction'>,
  ops: SerializedCrudOperation[],
  body: unknown,
): Promise<RowVersionConflict | null> {
  const conflict = readConflict(body);
  if (!conflict) return null;
  const headOp = ops.find(
    (op) =>
      op.type === conflict.table &&
      op.id === conflict.rowId &&
      op.op === conflict.operation &&
      queuedVersion(op) === conflict.incomingVersion,
  );
  if (!headOp || !Number.isSafeInteger(headOp.op_id)) return null;

  const batchOpIds = new Set<number>();
  const batchTxIds = new Set<number>();
  for (const op of ops) {
    if (Number.isSafeInteger(op.op_id)) batchOpIds.add(op.op_id as number);
    if (Number.isSafeInteger(op.tx_id)) batchTxIds.add(op.tx_id as number);
  }

  const resolved = await database.writeTransaction(async (tx) => {
    const head = await tx.getOptional<QueueRow>(
      'SELECT id, tx_id, data FROM ps_crud WHERE id = ?',
      [headOp.op_id],
    );
    if (!head || head.tx_id !== (headOp.tx_id ?? null)) return false;
    const original = queuedData(head);
    if (
      !original ||
      original.id !== conflict.rowId ||
      original.type !== conflict.table ||
      original.op !== conflict.operation ||
      !isDeepStrictEqual(original.old, headOp.old) ||
      !isDeepStrictEqual(original.data, headOp.data)
    ) {
      return false;
    }

    const removed = await convergeConflict(tx, head, conflict, batchOpIds, batchTxIds);
    if (!removed || removed.length === 0) return false;

    await appendSyncRejection(tx, {
      identityId: conflict.identityId,
      tableName: conflict.table,
      rowId: conflict.rowId,
      incomingVersion: conflict.incomingVersion,
      currentVersion: conflict.currentVersion,
      reason: conflict.reason,
      payload: JSON.stringify({ ops: removed.map((row) => JSON.parse(row.data) as unknown) }),
    });

    const removedIds = removed.map((row) => row.id);
    for (let offset = 0; offset < removedIds.length; offset += 500) {
      const chunk = removedIds.slice(offset, offset + 500);
      await tx.execute(
        `DELETE FROM ps_crud WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      );
    }
    return true;
  });
  return resolved ? conflict : null;
}
