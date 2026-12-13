import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';

interface SchedulingReconcileCrudDelegate {
  upsert(args: {
    where: { operationId: string };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface SchedulingReconcileCrudDatabase {
  readonly schedulingReconcileOperation?: SchedulingReconcileCrudDelegate;
}

export function isSchedulingReconcileCrudTable(tableName: string): boolean {
  return tableName === 'scheduling_reconcile_operations';
}

/**
 * Appends scheduling reconcile receipts. The server model's primary key is
 * `operation_id`; the local PowerSync row `id` carries exactly that value, so
 * it maps directly instead of through the generic upsert-by-id path.
 *
 * Receipts are append-only audit facts: a stale client may replay the same PUT
 * idempotently, but it may not rewrite or delete an existing receipt.
 */
export async function executeSchedulingReconcileCrudOperation(
  db: SchedulingReconcileCrudDatabase,
  identityId: string,
  operation: CrudOperation,
): Promise<void> {
  const delegate = db.schedulingReconcileOperation;
  if (!delegate) throw new Error('SchedulingReconcileOperation Prisma delegate is unavailable');
  if (operation.op !== 'PUT') {
    throw new TypeError('Scheduling reconcile receipts are append-only');
  }

  const data = normalizeCrudData(operation.type, operation.data);
  if (data.operationId !== undefined && data.operationId !== operation.id) {
    throw new TypeError('Scheduling reconcile receipt operation_id cannot be mutated');
  }
  const record = { ...data, operationId: operation.id, identityId };
  const update = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== 'operationId' && key !== 'identityId'),
  );
  await delegate.upsert({
    where: { operationId: operation.id },
    create: record,
    update,
  });
}
