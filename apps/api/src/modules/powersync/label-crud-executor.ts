import type { Prisma } from '@memoflow/database';
import { labelCreationId, validateLabelName } from '@memoflow/label';
import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';

export class PowerSyncLabelIdentityConflictError extends Error {
  readonly code = 'label_identity_conflict';
  constructor(
    readonly rowId: string,
    readonly normalizedName: string,
    readonly canonicalId: string,
  ) {
    super('Label identity changed; rebind the pending label and its links before retrying.');
  }
}

/** Never merge a label independently of the offline links referencing its id. */
export async function executeLabelCrudOperation(
  db: Pick<Prisma.TransactionClient, 'label'>,
  identityId: string,
  op: CrudOperation,
): Promise<void> {
  const id = op.id;
  if (op.op === 'DELETE') {
    await db.label.deleteMany({ where: { id, identityId } });
    return;
  }
  const fields = normalizeCrudData('labels', op.data);
  const name = typeof fields.name === 'string' ? validateLabelName(fields.name) : undefined;
  const editable = {
    ...name,
    ...(typeof fields.color === 'string' || fields.color === null ? { color: fields.color } : {}),
    ...(typeof fields.updatedAt === 'string' ? { updatedAt: fields.updatedAt } : {}),
  };
  if (op.op === 'PATCH') {
    await db.label.updateMany({ where: { id, identityId }, data: editable });
    return;
  }
  if (!name || fields.normalizedName !== name.normalizedName)
    throw new PowerSyncPermanentUploadError('Invalid label normalization');

  // The two unique constraints arbitrate concurrent creates. Unlike an upsert
  // by id, a losing insert cannot overwrite an edited or renamed winner.
  const result = await db.label.createMany({
    data: {
      ...editable,
      ...name,
      identityId,
      id,
      ...(typeof fields.createdAt === 'string' ? { createdAt: fields.createdAt } : {}),
    },
    skipDuplicates: true,
  });
  if (result.count === 1) return;
  const winner = await db.label.findFirst({
    where: { identityId, normalizedName: name.normalizedName },
    select: { id: true },
  });
  if (winner?.id === id) return;
  const canonicalId =
    winner?.id ??
    (await labelCreationId(identityId, name.normalizedName, (candidate) =>
      db.label.findFirst({
        where: { identityId, id: candidate },
        select: { normalizedName: true },
      }),
    ));
  if (canonicalId === id) throw new Error('Label ownership changed during upload');
  // The surrounding transaction (including the inbox claim) rolls back.
  throw new PowerSyncLabelIdentityConflictError(id, name.normalizedName, canonicalId);
}
