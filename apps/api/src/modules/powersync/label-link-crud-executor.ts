import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';

interface CountResult {
  readonly count: number;
}

interface LabelLinkCrudDelegate {
  upsert(args: {
    where: Record<string, unknown>;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<CountResult>;
}

export interface LabelLinkCrudDatabase {
  readonly goalLabel?: LabelLinkCrudDelegate;
  readonly taskLabel?: LabelLinkCrudDelegate;
}

export function isLabelLinkCrudTable(tableName: string): boolean {
  return tableName === 'goal_labels' || tableName === 'task_labels';
}

/**
 * Applies Shared Label link rows whose canonical Prisma identity is the
 * composite (identity, subject, label) key. PowerSync's row `id` is a transport
 * identity derived from that same business key; it must never become product
 * identity or be written to a table that has no `id` column.
 *
 * A real SDK DELETE carries no `data`: the business key only exists in the
 * tracked previous values, so the delete resolves from `old` alone.
 */
export async function executeLabelLinkCrudOperation(
  db: LabelLinkCrudDatabase,
  identityId: string,
  operation: CrudOperation,
): Promise<void> {
  const isGoal = operation.type === 'goal_labels';
  const delegate = isGoal ? db.goalLabel : db.taskLabel;
  if (!delegate) throw new Error(`${operation.type} Prisma delegate is unavailable`);

  if (operation.op === 'PATCH') {
    throw new PowerSyncPermanentUploadError(
      `${operation.type} PATCH is not supported; use DELETE + PUT`,
    );
  }

  if (operation.op === 'DELETE') {
    const old = normalizeCrudData(operation.type, operation.old);
    const businessKey = isGoal
      ? {
          identityId,
          goalId: requiredLinkKey(operation.type, old.goalId, 'goalId'),
          labelId: requiredLinkKey(operation.type, old.labelId, 'labelId'),
        }
      : {
          identityId,
          taskPlanId: requiredLinkKey(operation.type, old.taskPlanId, 'taskPlanId'),
          labelId: requiredLinkKey(operation.type, old.labelId, 'labelId'),
        };
    // deleteMany takes the scalar where input; the compound unique input is
    // only valid for upsert/findUnique/update.
    await delegate.deleteMany({ where: businessKey });
    return;
  }

  if (operation.op !== 'PUT') {
    throw new PowerSyncPermanentUploadError(`Unsupported ${operation.op} on ${operation.type}`);
  }

  const data = normalizeCrudData(operation.type, operation.data);
  const businessKey = isGoal
    ? {
        identityId,
        goalId: requiredLinkKey(operation.type, data.goalId, 'goalId'),
        labelId: requiredLinkKey(operation.type, data.labelId, 'labelId'),
      }
    : {
        identityId,
        taskPlanId: requiredLinkKey(operation.type, data.taskPlanId, 'taskPlanId'),
        labelId: requiredLinkKey(operation.type, data.labelId, 'labelId'),
      };
  await delegate.upsert({
    where: isGoal
      ? { identityId_goalId_labelId: businessKey }
      : { identityId_taskPlanId_labelId: businessKey },
    create: businessKey,
    update: {},
  });
}

/**
 * A link row without its complete business key can never be applied. It is a
 * permanently invalid row, not a transient fault: the upload is quarantined so
 * the rest of the queue keeps flowing instead of retrying forever.
 */
function requiredLinkKey(tableName: string, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PowerSyncPermanentUploadError(
      `PowerSync Label link CRUD requires ${field} on ${tableName}`,
    );
  }
  return value;
}
