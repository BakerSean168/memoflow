import type { AbstractPowerSyncDatabase, CrudTransaction } from '@powersync/common';
import { isRecord } from '@memoflow/utils/shared';

/**
 * Local-only tables whose queued rows are never uploaded. They must not count
 * as sync debt: they are purged when a Profile is promoted to sync mode and
 * deleting them loses nothing the server could hold.
 */
export const NON_SYNCABLE_LOCAL_CRUD_TABLES = [
  'accounts',
  'ai_provider_configs',
  'ai_provider_onboarding_sessions',
  'ai_provider_secrets',
  'ai_local_agent_connections',
  'ai_local_conversations',
  'ai_local_conversation_items',
  'ai_local_mcp_clients',
  'ai_local_gateway_audit',
  'task_goal_outbox',
] as const;

export interface CrudQueueCountReader {
  get<R>(sql: string, parameters?: unknown[]): Promise<R>;
}

/** Syncable CRUD rows still waiting for upload (download-only health misses these). */
export async function countPendingSyncableCrud(read: CrudQueueCountReader): Promise<number> {
  const placeholders = NON_SYNCABLE_LOCAL_CRUD_TABLES.map(() => '?').join(', ');
  const row = await read.get<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM ps_crud
     WHERE json_extract(data, '$.type') NOT IN (${placeholders})`,
    [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
  );
  return typeof row?.count === 'number' && Number.isFinite(row.count) ? row.count : 0;
}

export interface SerializedCrudOperation extends Record<string, unknown> {
  op: 'PUT' | 'PATCH' | 'DELETE';
  type: string;
  id: string;
}

function assertSerializedCrudOperation(value: unknown): asserts value is SerializedCrudOperation {
  if (!isRecord(value)) {
    throw new Error('PowerSync CRUD entry serialized to a non-object value');
  }

  if (value.op !== 'PUT' && value.op !== 'PATCH' && value.op !== 'DELETE') {
    throw new Error('PowerSync CRUD entry serialized with an unsupported operation');
  }
  if (typeof value.type !== 'string' || value.type.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a table type');
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a row id');
  }
}

export function serializeCrudTransaction(transaction: CrudTransaction): SerializedCrudOperation[] {
  return transaction.crud.map((entry) => {
    const value = entry.toJSON();
    assertSerializedCrudOperation(value);
    return value;
  });
}

/**
 * Ops per uplink request. The API accepts a `transactions` array and applies
 * every op inside one Prisma transaction, so grouping is a client-side choice:
 * at ~1-3KB/op a 50-op batch is roughly 50-150KB, far inside the API's body
 * parser, while a 100-row backlog drains in two round trips instead of one per
 * local SQLite transaction.
 */
export const UPLOAD_BATCH_MAX_OPS = 50;

/**
 * Byte budget per uplink request. Ops are not uniformly small — notification
 * content and JSON payload columns can be tens of KB each — so the op cap alone
 * cannot bound the body. Staying under the API's parser limit matters more than
 * batching here: an oversized request fails with 413 on every retry and would
 * block the queue behind rows that used to upload one transaction at a time.
 */
export const UPLOAD_BATCH_MAX_BYTES = 512 * 1024;

export interface CrudUploadTransaction {
  /** The SDK transaction, used as the acknowledgement boundary. */
  readonly transaction: CrudTransaction;
  readonly ops: SerializedCrudOperation[];
}

export interface CrudUploadBatch {
  /** Whole local transactions in queue order; each keeps its own ops grouping. */
  readonly transactions: CrudUploadTransaction[];
  /** Every op of the batch flattened in upload order, for conflict resolution. */
  readonly ops: SerializedCrudOperation[];
  /**
   * The newest transaction of the batch. `complete()` acknowledges it and every
   * earlier transaction emitted with it, so it is the only acknowledgement the
   * upload needs after a successful request.
   */
  readonly last: CrudTransaction;
}

/**
 * Collects queued local transactions into a single upload batch.
 *
 * Uses `getCrudTransactions()`, not `getCrudBatch(limit)`: the latter may split
 * one local transaction across two batches, which would break ADR-125's
 * "one upload, one Prisma transaction, no half write" contract when the second
 * batch fails. The iterator always yields whole transactions and its
 * `complete()` acknowledges all of them at once.
 *
 * The first transaction is always taken, even when it alone exceeds either
 * budget: that is exactly what the per-transaction upload did, so an oversized
 * row keeps its existing behaviour instead of becoming unuploadable.
 */
export async function collectCrudUploadBatch(
  database: Pick<AbstractPowerSyncDatabase, 'getCrudTransactions'>,
  maxOps: number = UPLOAD_BATCH_MAX_OPS,
  maxBytes: number = UPLOAD_BATCH_MAX_BYTES,
): Promise<CrudUploadBatch | null> {
  const transactions: CrudUploadTransaction[] = [];
  const ops: SerializedCrudOperation[] = [];
  let bytes = 0;
  for await (const transaction of database.getCrudTransactions()) {
    const transactionOps = serializeCrudTransaction(transaction);
    if (transactionOps.length === 0) continue;
    const transactionBytes = Buffer.byteLength(JSON.stringify(transactionOps), 'utf8');
    if (transactions.length > 0 && bytes + transactionBytes > maxBytes) break;
    transactions.push({ transaction, ops: transactionOps });
    ops.push(...transactionOps);
    bytes += transactionBytes;
    if (ops.length >= maxOps) break;
  }
  const last = transactions[transactions.length - 1];
  if (!last) return null;
  return { transactions, ops, last: last.transaction };
}
