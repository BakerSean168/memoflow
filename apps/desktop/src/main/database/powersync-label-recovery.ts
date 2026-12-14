import { isDeepStrictEqual } from 'node:util';
import type { AbstractPowerSyncDatabase } from '@powersync/common';
import { isRecord } from '@memoflow/utils/shared';
import type { SerializedCrudOperation } from './powersync-crud';

const subjects = { goal_labels: 'goal_id', task_labels: 'task_plan_id' } as const;
type Link = keyof typeof subjects;

interface QueuedRow {
  id: number;
  tx_id: number | null;
  data: string;
}

function conflictProof(body: unknown, ops: SerializedCrudOperation[]) {
  if (
    !isRecord(body) ||
    body.ok !== false ||
    body.code !== 409 ||
    !isRecord(body.error) ||
    body.error.code !== 'CONFLICT' ||
    !isRecord(body.error.context)
  )
    return null;
  const { code, identityId, rowId, canonicalId, normalizedName } = body.error.context;
  if (
    code !== 'label_identity_conflict' ||
    typeof identityId !== 'string' ||
    !identityId ||
    typeof rowId !== 'string' ||
    !rowId ||
    typeof canonicalId !== 'string' ||
    !canonicalId ||
    canonicalId === rowId ||
    typeof normalizedName !== 'string' ||
    !normalizedName
  )
    return null;
  const operation = ops.find(
    (op) =>
      op.type === 'labels' &&
      op.op === 'PUT' &&
      op.id === rowId &&
      isRecord(op.data) &&
      op.data.identity_id === identityId &&
      op.data.normalized_name === normalizedName,
  );
  if (!operation || !Number.isSafeInteger(operation.op_id)) return null;
  return { identityId, rowId, canonicalId, normalizedName, operation };
}

/**
 * PowerSync views cannot update an id; deleting and reinserting through the
 * views would enqueue new domain operations. Like preference-id recovery,
 * re-key the SDK cache, dirty markers and pending CRUD together. No queue row
 * is completed or removed; retry keeps all original transaction boundaries.
 */
export async function recoverLabelCanonicalId(
  db: Pick<AbstractPowerSyncDatabase, 'writeTransaction'>,
  ops: SerializedCrudOperation[],
  body: unknown,
): Promise<boolean> {
  const proof = conflictProof(body, ops);
  if (!proof) return false;
  const { identityId, rowId, canonicalId, normalizedName, operation } = proof;
  return db.writeTransaction(async (tx) => {
    const queue = await tx.getAll<QueuedRow>(
      `SELECT id,tx_id,data FROM ps_crud WHERE
       (json_extract(data,'$.type')='labels' AND json_extract(data,'$.id')=?)
       OR (json_extract(data,'$.type') IN ('goal_labels','task_labels')
         AND (json_extract(data,'$.data.label_id')=? OR json_extract(data,'$.old.label_id')=?))
       ORDER BY id`,
      [rowId, rowId, rowId],
    );
    const head = queue[0];
    if (!head || head.id !== operation.op_id || head.tx_id !== (operation.tx_id ?? null))
      return false;
    const original = JSON.parse(head.data);
    if (
      original.op !== 'PUT' ||
      original.type !== 'labels' ||
      original.id !== rowId ||
      !isDeepStrictEqual(original.data, operation.data)
    )
      return false;

    const local = await tx.getOptional<{ identity_id: string; normalized_name: string }>(
      'SELECT identity_id,normalized_name FROM labels WHERE id=?',
      [rowId],
    );
    const canonical = await tx.getOptional<{ identity_id: string; normalized_name: string }>(
      'SELECT identity_id,normalized_name FROM labels WHERE id=?',
      [canonicalId],
    );
    if (
      (local && local.identity_id !== identityId) ||
      (canonical &&
        (canonical.identity_id !== identityId || canonical.normalized_name !== normalizedName))
    )
      return false;

    const changes: { id: number; data: string }[] = [];
    const edits: Record<string, unknown> = {};
    const keys = new Map<string, { table: 'labels' | Link; from: string; to: string }>();
    const remember = (table: 'labels' | Link, from: string, to: string) =>
      keys.set(table + ':' + from, { table, from, to });
    let deleted = false;
    for (const row of queue) {
      const entry = JSON.parse(row.data) as SerializedCrudOperation;
      if (entry.type === 'labels') {
        if (
          isRecord(entry.data) &&
          entry.data.identity_id !== undefined &&
          entry.data.identity_id !== identityId
        )
          return false;
        if (entry.op === 'DELETE') deleted = true;
        if (entry.op === 'PATCH' && isRecord(entry.data)) {
          for (const field of ['name', 'normalized_name', 'color', 'updated_at']) {
            if (field in entry.data) edits[field] = entry.data[field];
          }
        }
        if (entry.op === 'PUT' && row.id !== head.id) return false;
        remember('labels', rowId, canonicalId);
        entry.id = canonicalId;
      } else {
        const table = entry.type as Link;
        const data = entry.op === 'DELETE' ? entry.old : entry.data;
        if (!isRecord(data) || data.label_id !== rowId) return false;
        const subject = data[subjects[table]];
        if (
          typeof subject !== 'string' ||
          !subject ||
          entry.id !== identityId + ':' + subject + ':' + rowId ||
          (data.identity_id !== undefined && data.identity_id !== identityId)
        )
          return false;
        const newId = identityId + ':' + subject + ':' + canonicalId;
        remember(table, entry.id, newId);
        data.label_id = canonicalId;
        entry.id = newId;
      }
      changes.push({ id: row.id, data: JSON.stringify(entry) });
    }
    if (!local && !deleted) return false;
    // Include existing links even when their PUT is outside this request.
    for (const table of Object.keys(subjects) as Link[]) {
      const links = await tx.getAll<{ id: string; subject: string }>(
        `SELECT id,${subjects[table]} AS subject FROM ${table} WHERE identity_id=? AND label_id=?`,
        [identityId, rowId],
      );
      for (const link of links) {
        if (link.id !== identityId + ':' + link.subject + ':' + rowId) return false;
        remember(table, link.id, identityId + ':' + link.subject + ':' + canonicalId);
      }
    }
    for (const { table, from, to } of keys.values()) {
      if (table === 'labels') {
        // A download may have installed the winner while the request was in
        // flight. Its metadata wins over the losing initial PUT; retain edits
        // made after that PUT, including a user clearing the color.
        if (canonical && local) {
          const current = await tx.get<{ data: string }>(
            'SELECT data FROM ps_data__labels WHERE id=?',
            [to],
          );
          await tx.execute('UPDATE ps_data__labels SET data=? WHERE id=?', [
            JSON.stringify({ ...JSON.parse(current.data), ...edits }),
            to,
          ]);
        } else if (local) {
          await tx.execute(
            'INSERT INTO ps_data__labels(id,data) SELECT ?,data FROM ps_data__labels WHERE id=?',
            [to, from],
          );
        }
      } else {
        await tx.execute(
          `INSERT OR IGNORE INTO ps_data__${table}(id,data)
           SELECT ?,json_set(data,'$.label_id',?) FROM ps_data__${table} WHERE id=?`,
          [to, canonicalId, from],
        );
      }
      await tx.execute(`DELETE FROM ps_data__${table} WHERE id=?`, [from]);
      await tx.execute('INSERT OR IGNORE INTO ps_updated_rows(row_type,row_id) VALUES (?,?)', [
        table,
        to,
      ]);
      await tx.execute('DELETE FROM ps_updated_rows WHERE row_type=? AND row_id=?', [table, from]);
    }
    for (const change of changes)
      await tx.execute('UPDATE ps_crud SET data=? WHERE id=?', [change.data, change.id]);
    return true;
  });
}
