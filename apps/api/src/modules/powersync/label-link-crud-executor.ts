import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';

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
    throw new TypeError(`${operation.type} PATCH is not supported; use DELETE + PUT`);
  }

  const data = normalizeCrudData(operation.type, operation.data);
  const old = normalizeCrudData(operation.type, operation.old);
  const labelId = requiredString(data.labelId ?? old.labelId, 'labelId');

  if (isGoal) {
    const goalId = requiredString(data.goalId ?? old.goalId, 'goalId');
    const businessKey = { identityId, goalId, labelId };
    await applyLink(delegate, operation, businessKey, {
      unique: { identityId_goalId_labelId: businessKey },
      flat: businessKey,
    });
    return;
  }

  const taskPlanId = requiredString(data.taskPlanId ?? old.taskPlanId, 'taskPlanId');
  const businessKey = { identityId, taskPlanId, labelId };
  await applyLink(delegate, operation, businessKey, {
    unique: { identityId_taskPlanId_labelId: businessKey },
    flat: businessKey,
  });
}

async function applyLink(
  delegate: LabelLinkCrudDelegate,
  operation: CrudOperation,
  businessKey: Record<string, string>,
  where: {
    unique: Record<string, unknown>;
    flat: Record<string, string>;
  },
): Promise<void> {
  if (operation.op === 'DELETE') {
    // deleteMany takes the scalar where input; the compound unique input is
    // only valid for upsert/findUnique/update.
    await delegate.deleteMany({ where: where.flat });
    return;
  }
  if (operation.op !== 'PUT') {
    throw new TypeError(`Unsupported ${operation.op} on ${operation.type}`);
  }
  await delegate.upsert({
    where: where.unique,
    create: businessKey,
    update: {},
  });
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`PowerSync Label link CRUD requires ${field}`);
  }
  return value;
}
