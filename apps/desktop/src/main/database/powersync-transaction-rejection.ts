import type { AbstractPowerSyncDatabase } from '@powersync/common';
import { isDeepStrictEqual } from 'node:util';
import type { CrudUploadBatch, SerializedCrudOperation } from './powersync-crud';
import { appendSyncRejection } from './powersync-rejection-journal';

/**
 * Server rejection of one original local SQLite transaction because an
 * operation in it is permanently invalid. The API rolled the whole request
 * back, so every op of that transaction is still queued. Persist the failure
 * in the durable sync-rejection journal and discard only this transaction, then
 * let the connector retry the remaining local transactions.
 */
export interface TransactionRejection {
  readonly identityId: string;
  readonly transactionIndex: number;
  readonly transactionCount: number;
  readonly operationIndex: number;
  readonly operation: Pick<SerializedCrudOperation, 'op' | 'type' | 'id'>;
  readonly prismaCode?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRejection(body: unknown): TransactionRejection | null {
  if (!record(body) || body.ok !== false || body.code !== 422 || !record(body.error)) return null;
  if (body.error.code !== 'VALIDATION_ERROR' || !record(body.error.context)) return null;
  const context = body.error.context;
  if (context.code !== 'sync_transaction_rejected') return null;

  const { identityId, transactionIndex, transactionCount, operationIndex, operation } = context;
  if (typeof identityId !== 'string' || !identityId) return null;
  if (!Number.isSafeInteger(transactionIndex) || (transactionIndex as number) < 0) return null;
  if (!Number.isSafeInteger(transactionCount) || (transactionCount as number) < 1) return null;
  if (
    (transactionIndex as number) >= (transactionCount as number) ||
    !Number.isSafeInteger(operationIndex) ||
    (operationIndex as number) < 0 ||
    !record(operation)
  )
    return null;
  const { op, type, id } = operation;
  if ((op !== 'PUT' && op !== 'PATCH' && op !== 'DELETE') || typeof type !== 'string' || !type) {
    return null;
  }
  if (typeof id !== 'string' || !id) return null;
  if (context.prismaCode !== undefined && typeof context.prismaCode !== 'string') return null;

  const prismaCode =
    typeof context.prismaCode === 'string' && /^P\d{4}$/.test(context.prismaCode)
      ? context.prismaCode
      : undefined;
  return {
    identityId,
    transactionIndex: transactionIndex as number,
    transactionCount: transactionCount as number,
    operationIndex: operationIndex as number,
    operation: { op, type, id },
    ...(prismaCode ? { prismaCode } : {}),
  };
}

interface QueueRow {
  readonly id: number;
  readonly tx_id: number | null;
  readonly data: string;
}

/**
 * Returns the persisted rejection, or `null` when the response is not an
 * authorised transaction rejection for the queued batch. A `null` result leaves
 * every queued op untouched so the connector keeps the existing retry path.
 */
export async function persistRejectedTransaction(
  database: Pick<AbstractPowerSyncDatabase, 'writeTransaction'>,
  batch: CrudUploadBatch,
  body: unknown,
): Promise<TransactionRejection | null> {
  const rejection = readRejection(body);
  if (!rejection || rejection.transactionCount !== batch.transactions.length) return null;

  const entry = batch.transactions[rejection.transactionIndex];
  if (!entry || rejection.operationIndex >= entry.ops.length) return null;
  const operation = entry.ops[rejection.operationIndex]!;
  if (
    operation.op !== rejection.operation.op ||
    operation.type !== rejection.operation.type ||
    operation.id !== rejection.operation.id
  )
    return null;

  const txId = entry.ops[0]?.tx_id;
  if (typeof txId !== 'number' || !Number.isSafeInteger(txId)) return null;
  const expectedOps = entry.ops;

  const persisted = await database.writeTransaction(async (tx) => {
    const queued = await tx.getAll<QueueRow>(
      'SELECT id, tx_id, data FROM ps_crud WHERE tx_id = ? ORDER BY id',
      [txId],
    );
    if (queued.length !== expectedOps.length) return false;
    for (const [index, row] of queued.entries()) {
      if (row.tx_id !== txId) return false;
      let queuedOp: unknown;
      try {
        queuedOp = JSON.parse(row.data);
      } catch {
        return false;
      }
      const expected = expectedOps[index]!;
      // ps_crud.data carries the op payload, not the queue's op_id/tx_id
      // columns; those are verified separately against the row.
      if (
        !record(queuedOp) ||
        queuedOp.op !== expected.op ||
        queuedOp.type !== expected.type ||
        queuedOp.id !== expected.id ||
        !isDeepStrictEqual(queuedOp.data, expected.data) ||
        !isDeepStrictEqual(queuedOp.old, expected.old)
      )
        return false;
    }

    await appendSyncRejection(tx, {
      identityId: rejection.identityId,
      tableName: '*',
      rowId: `tx:${txId}`,
      reason: 'permanent_rejection',
      payload: JSON.stringify({
        code: 'sync_transaction_rejected',
        ...(rejection.prismaCode ? { prismaCode: rejection.prismaCode } : {}),
        transactionIndex: rejection.transactionIndex,
        transactionCount: rejection.transactionCount,
        operationIndex: rejection.operationIndex,
        operation: rejection.operation,
        ops: expectedOps,
      }),
    });
    await tx.execute('DELETE FROM ps_crud WHERE tx_id = ?', [txId]);
    return true;
  });
  return persisted ? rejection : null;
}
