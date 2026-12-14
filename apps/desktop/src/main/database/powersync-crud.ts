import { createHash } from 'node:crypto';
import type { AbstractPowerSyncDatabase, CrudTransaction } from '@powersync/common';
import { isRecord } from '@memoflow/utils/shared';

/**
 * Local-only tables whose queued rows are never uploaded. They must not count
 * as sync debt: they are purged when a Profile is promoted to sync mode and
 * deleting them loses nothing the server could hold.
 */
export const NON_SYNCABLE_LOCAL_CRUD_TABLES = [
  'accounts',
  'ai_conversation_attention',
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
  return normalizeCount(row?.count);
}

/**
 * Tables that hold offline work outside the CRUD upload queue. The profile
 * outbox coalesces nickname/bio delivery and the avatar row records a local
 * image edit that has not reached the cloud yet. Both are real unsynced data:
 * deleting the Profile would drop them exactly like a queued CRUD row.
 */
const PENDING_SYNC_DEBT_TABLES = [
  'ps_crud',
  'account_profile_sync_outbox',
  'account_profile_avatar_sync',
  'desktop_sync_row_conflicts',
] as const;

/**
 * Every local change that must reach the cloud before a Profile may be removed
 * or signed out: syncable CRUD rows, the coalesced profile-sync outbox and a
 * pending avatar, plus the original transactions rejected by the server.
 *
 * One implementation for the live database and for a closed Profile's SQLite
 * file, so both guards count the same debt. A table that does not exist holds
 * no rows — an unopened pre-upgrade Profile database is empty for that table,
 * never a source of truth to migrate.
 */
export async function countPendingSyncChanges(read: CrudQueueCountReader): Promise<number> {
  const placeholders = PENDING_SYNC_DEBT_TABLES.map(() => '?').join(', ');
  const present = await read.get<{ names: string | null }>(
    `SELECT group_concat(name) as names
     FROM sqlite_master
     WHERE name IN (${placeholders})`,
    [...PENDING_SYNC_DEBT_TABLES],
  );
  const tables = new Set((present?.names ?? '').split(','));
  let total = 0;
  if (tables.has('ps_crud')) total += await countPendingSyncableCrud(read);
  if (tables.has('account_profile_sync_outbox')) {
    const row = await read.get<{ count: number }>(
      'SELECT COUNT(*) as count FROM account_profile_sync_outbox',
    );
    total += normalizeCount(row?.count);
  }
  if (tables.has('account_profile_avatar_sync')) {
    const row = await read.get<{ count: number }>(
      'SELECT COUNT(*) as count FROM account_profile_avatar_sync WHERE pending = 1',
    );
    total += normalizeCount(row?.count);
  }
  if (tables.has('desktop_sync_row_conflicts')) {
    // Unlike a stale revision resolved in favor of a downloaded winner, a
    // rejected transaction survives only here. Queue completion is not sync.
    const row = await read.get<{ count: number }>(
      "SELECT COUNT(*) as count FROM desktop_sync_row_conflicts WHERE reason = 'permanent_rejection'",
    );
    total += normalizeCount(row?.count);
  }
  return total;
}

function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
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
  readonly transactionId: string;
  readonly ops: SerializedCrudOperation[];
}

export interface CrudUploadBatch {
  /** Whole local transactions in queue order; each keeps its own ops grouping. */
  readonly transactions: CrudUploadTransaction[];
  /** Every op of the batch flattened in upload order, for conflict resolution. */
  readonly ops: SerializedCrudOperation[];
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
  database: Pick<AbstractPowerSyncDatabase, 'getCrudTransactions' | 'getClientId'>,
  maxOps: number = UPLOAD_BATCH_MAX_OPS,
  maxBytes: number = UPLOAD_BATCH_MAX_BYTES,
): Promise<CrudUploadBatch | null> {
  const transactions: CrudUploadTransaction[] = [];
  const ops: SerializedCrudOperation[] = [];
  let bytes = Buffer.byteLength('{"transactions":[]}');
  const databaseId = await database.getClientId();
  for await (const transaction of database.getCrudTransactions()) {
    const transactionOps = serializeCrudTransaction(transaction);
    if (transactionOps.length === 0) continue;
    // The SDK persists the database ID and monotonically increasing CRUD row
    // IDs across restarts. Neither the request boundary nor the current session
    // participates. Include the original operations to bind the receipt to the
    // exact queued edit, not just to a reusable business row ID.
    const transactionId = createHash('sha256')
      .update(
        JSON.stringify([
          databaseId,
          transaction.transactionId,
          transaction.crud[0]!.clientId,
          transactionOps,
        ]),
      )
      .digest('hex');
    const transactionBytes = Buffer.byteLength(
      JSON.stringify({ transactionId, ops: transactionOps }),
      'utf8',
    );
    if (transactions.length > 0) {
      bytes += 1; // JSON array separator
      if (ops.length + transactionOps.length > maxOps || bytes + transactionBytes > maxBytes) break;
    }
    transactions.push({ transaction, transactionId, ops: transactionOps });
    ops.push(...transactionOps);
    bytes += transactionBytes;
    if (ops.length >= maxOps) break;
  }
  return transactions.length ? { transactions, ops } : null;
}
