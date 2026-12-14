import { sanitizeConversationTitle } from '@memoflow/ai-contracts';
import { createHash } from 'node:crypto';
/**
 * PowerSync CRUD batch executor
 *
 * Receives batched write operations from PowerSync clients and applies
 * them to Postgres via Prisma inside a transaction.
 */

import {
  isPermanentDataError,
  isPrismaError,
  isUniqueConstraintError,
} from '@memoflow/utils/errors';
import { createLogger } from '@memoflow/utils/logger';
import { normalizeCrudData } from './crud-normalization.js';
import {
  PowerSyncRowVersionConflictError,
  ROW_VERSION_GUARDED_TABLES,
  executeRowVersionGuardedCrudOperation,
} from './row-version-guard.js';
import {
  PowerSyncPreferenceConflictError,
  executeUserPreferenceCrudOperation,
} from './user-preference-crud-executor.js';
import { executeRelationCrudOperation } from './relation-crud-executor.js';
import { executeRoutineCompoundCrudOperation } from './routine-compound-crud-executor.js';
import {
  executeLabelCrudOperation,
  PowerSyncLabelIdentityConflictError,
} from './label-crud-executor.js';
import { executeLabelLinkCrudOperation, isLabelLinkCrudTable } from './label-link-crud-executor.js';
import {
  executeSchedulingReconcileCrudOperation,
  isSchedulingReconcileCrudTable,
} from './scheduling-reconcile-crud-executor.js';
import {
  collectFactProjectionScope,
  createFactProjectionScope,
  executeGoalTaskFactCrudOperation,
  isGoalTaskFactTable,
  projectFactDerivedState,
} from './goal-task-fact-crud-executor.js';
import {
  IDENTITY_ID_TABLES,
  TABLE_TO_MODEL,
  getPrismaDelegate,
  type CrudDelegate,
  type CrudDelegateContainer,
} from './table-mapping.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';

const logger = createLogger('PowerSyncCrudExecutor');

/** JSON.stringify cannot represent BigInt; keep replay comparisons structural. */
function comparableCrudValue(value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Natural (business) unique keys that exist on tables flowing through the
 * generic PUT upsert. `id` is only the PowerSync row identity: when the server
 * and a client independently create the same logical row they receive different
 * ids, and a raw upsert-by-id collides on the natural key (P2002). See #1125.
 *
 * Keep this list in sync with `@@unique` constraints (excluding those that
 * include `id`) in packages/database/prisma/schema. Version-guarded tables own
 * their natural-key convergence in `row-version-guard.ts`; `task_occurrences`
 * is intentionally absent here because it is handled there with its
 * generation-vs-execution merge rule.
 */
const NATURAL_KEY_BY_TABLE: Readonly<Record<string, readonly string[]>> = {
  goal_records: ['identityId', 'sourceType', 'sourceId'],
  notification_delivery_decisions: ['identityId', 'notificationId', 'channel'],
  notification_dispatch_outbox: ['identityId', 'idempotencyKey'],
  notification_interactions: ['identityId', 'idempotencyKey'],
  routine_interactions: ['identityId', 'idempotencyKey'],
  routine_local_occurrences: ['identityId', 'routineId', 'occurrenceKey', 'scheduleRevision'],
  routine_local_runtime_state: ['identityId', 'deviceId', 'routineId'],
};

function buildPutRecord(
  tableName: string,
  identityId: string,
  operation: CrudOperation,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ...normalizeCrudData(tableName, operation.data),
    id: operation.id,
  };
  if (IDENTITY_ID_TABLES.has(tableName)) {
    record.identityId = identityId;
  }
  return record;
}

function buildNaturalKeyWhere(
  tableName: string,
  record: Record<string, unknown>,
): Record<string, unknown> | null {
  const fields = NATURAL_KEY_BY_TABLE[tableName];
  if (!fields) return null;
  const where: Record<string, unknown> = {};
  // Tenant scope always participates in the lookup, even when the database
  // constraint does not include identityId. A conflicting row owned by another
  // identity must never be updated by this upload.
  if (typeof record.identityId === 'string') where.identityId = record.identityId;
  for (const field of fields) {
    const value = record[field];
    // A nullable component (e.g. goal_records.sourceType) cannot participate
    // in Postgres uniqueness; there is no conflict to resolve.
    if (value === undefined || value === null) return null;
    where[field] = value;
  }
  return where;
}

/**
 * Converges an upload onto the row that already owns its natural key.
 *
 * The existing row keeps its id (the natural key is authoritative business
 * identity), and the uploaded columns are applied to it with the same
 * last-write-wins semantics as the generic PUT path. We prefer merging over
 * skipping: a duplicate id must not discard a user edit (for example a locally
 * completed task occurrence), and replaying the same PUT is idempotent because
 * it always targets the same surviving row.
 */
async function mergeIntoNaturalKeyRow(
  delegate: CrudDelegate,
  tableName: string,
  uploadedId: string,
  record: Record<string, unknown>,
): Promise<boolean> {
  const where = buildNaturalKeyWhere(tableName, record);
  const lookup = delegate as unknown as {
    findFirst?: (args: {
      where: Record<string, unknown>;
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  };
  if (!where || typeof lookup.findFirst !== 'function') return false;

  const existing = await lookup.findFirst({ where, select: { id: true } });
  if (!existing || existing.id === uploadedId) return false;

  const data = { ...record };
  delete data.id;
  // The lookup is already tenant scoped; keep the write scoped as well so a
  // future refactor cannot turn this merge into a cross-identity update.
  const updateWhere: Record<string, unknown> = { id: existing.id };
  if (IDENTITY_ID_TABLES.has(tableName)) updateWhere.identityId = record.identityId;
  await delegate.update({ where: updateWhere, data });
  logger.warn('PowerSync CRUD natural-key conflict merged into existing row', {
    table: tableName,
    uploadedId,
    canonicalId: existing.id,
    naturalKey: where,
  });
  return true;
}

interface TenantScopedWriter {
  createMany(args: {
    data: Record<string, unknown>;
    skipDuplicates: true;
  }): Promise<{ count: number }>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

function genericWriteWhere(
  tableName: string,
  id: string,
  identityId: string,
): Record<string, unknown> {
  if (IDENTITY_ID_TABLES.has(tableName)) return { id, identityId };
  // `accounts` has no identity_id column: its id IS the authenticated identity.
  if (tableName === 'accounts') return { id: identityId };
  return { id };
}

/**
 * Generic PUT must never become an id-only upsert: `update: record` would let
 * any authenticated caller rewrite `identity_id` on another tenant's row.
 * Insert once, then apply the upload only inside the caller's ownership scope.
 * A row whose id is already owned elsewhere is reported as a conflict.
 */
async function executeGenericPut(
  delegate: CrudDelegate,
  tableName: string,
  identityId: string,
  operation: CrudOperation,
): Promise<void> {
  const record = buildPutRecord(tableName, identityId, operation);
  if (await mergeIntoNaturalKeyRow(delegate, tableName, operation.id, record)) return;
  if (!IDENTITY_ID_TABLES.has(tableName)) {
    if (tableName === 'accounts' && operation.id !== identityId) {
      throw new PowerSyncRowIdentityConflictError(tableName, operation.id);
    }
    await delegate.upsert({
      where: { id: operation.id },
      create: record,
      update: record,
    });
    return;
  }

  const writer = delegate as unknown as TenantScopedWriter;
  if (typeof writer.createMany !== 'function' || typeof writer.updateMany !== 'function') {
    throw new Error(`Tenant-scoped PowerSync write unavailable for ${tableName}`);
  }
  await writer.createMany({ data: record, skipDuplicates: true });
  const data = { ...record };
  delete data.id;
  const updated = await writer.updateMany({
    where: genericWriteWhere(tableName, operation.id, identityId),
    data,
  });
  if (updated.count !== 1) {
    throw new PowerSyncRowIdentityConflictError(tableName, operation.id);
  }
}

/**
 * Tables the upload path handles outside the generic Prisma delegate route:
 * composite-key link rows, compound Routine rows, scheduling receipts, reminder
 * consumptions and the read-only import/event surfaces.
 *
 * Every synced table of the shared PowerSync schema must be handled here; a
 * table the API cannot accept must be declared local-only by the client
 * instead of entering the upload queue.
 */
export const POWERSYNC_UPLOAD_TABLES: ReadonlySet<string> = new Set([
  ...Object.keys(TABLE_TO_MODEL),
  'goal_labels',
  'task_labels',
  'routine_profile_memberships',
  'routine_temporary_overrides',
  'scheduling_reconcile_operations',
  'goal_reminder_consumptions',
  'task_reminder_consumptions',
  'profile_import_sync_receipts',
  'profile_import_account_revisions',
  'profile_import_owner_presence',
  'notification_sync_events',
  'notification_desktop_cutovers',
]);

/**
 * A PowerSync row id already belongs to another identity. The upload must not
 * rewrite ownership (PUT/PATCH) or delete the row (DELETE); the client needs an
 * explicit conflict instead of a silent acknowledgement.
 */
export class PowerSyncRowIdentityConflictError extends Error {
  readonly code = 'row_identity_conflict';

  constructor(
    readonly table: string,
    readonly rowId: string,
  ) {
    super(`PowerSync row ${table}/${rowId} is owned by another identity`);
    this.name = 'PowerSyncRowIdentityConflictError';
  }
}

/**
 * A permanently invalid row (constraint or validation failure) rejects its
 * whole original local transaction. Connection/pool/transaction failures stay
 * fatal too, but keep their existing retry semantics: the client retries the
 * whole request without quarantining anything. The Prisma code vocabulary
 * lives in the shared error mapper (ADR-049).
 */
function isPermanentBatchFailure(error: unknown): boolean {
  // ADR-125 conflicts and preference CAS conflicts are deliberate signals that
  // must reach the client as 409; they are never reported as permanent data.
  if (error instanceof PowerSyncRowVersionConflictError) return false;
  if (error instanceof PowerSyncPreferenceConflictError) return false;
  if (error instanceof PowerSyncLabelIdentityConflictError) return false;
  if (error instanceof PowerSyncRowIdentityConflictError) return false;
  // A row the API can never apply (unmapped table, incomplete business key)
  // fails on every retry: quarantine it instead of wedging the whole queue.
  if (error instanceof PowerSyncPermanentUploadError) return true;
  return isPermanentDataError(error);
}

export class PowerSyncNotificationEventWriteForbidden extends Error {
  constructor(
    message = 'Notification sync events can only be written by an authorized Notification Owner',
  ) {
    super(message);
  }
}

export interface CrudTransaction {
  ops: CrudOperation[];
}

export interface CrudOperation {
  op: 'PUT' | 'PATCH' | 'DELETE';
  type: string;
  id: string;
  data?: Record<string, unknown>;
  old?: Record<string, unknown>;
}

export interface CrudBatchResult {
  transactionCount: number;
  operationCount: number;
}

/**
 * The server refused a whole original local SQLite transaction because one of
 * its operations is permanently invalid. Nothing from that transaction was
 * committed. The client must durably record this rejection, discard only this
 * transaction's queued ops, and retry the remaining local transactions.
 */
export class PowerSyncTransactionRejectedError extends Error {
  readonly code = 'sync_transaction_rejected';

  constructor(
    readonly transactionIndex: number,
    readonly transactionCount: number,
    readonly operationIndex: number,
    readonly operation: CrudOperation,
    readonly prismaCode?: string,
  ) {
    super(
      `Sync transaction ${transactionIndex + 1} of ${transactionCount} rejected: ` +
        `${operation.type} ${operation.op} ${operation.id} is permanently invalid` +
        (prismaCode ? ` (${prismaCode})` : ''),
    );
    this.name = 'PowerSyncTransactionRejectedError';
  }
}

interface CrudTransactionDatabase {
  $transaction<T>(callback: (tx: CrudDelegateContainer) => Promise<T>): Promise<T>;
  routineProfileMembership?: {
    findMany(args: {
      where: { identityId: string; profileId: { in: string[] } };
      select: { routineId: true };
    }): Promise<Array<{ routineId: string }>>;
  };
  routineDefinition?: {
    findMany(args: {
      where: { identityId: string };
      select: { id: true };
    }): Promise<Array<{ id: string }>>;
  };
}

export interface CrudBatchHooks {
  /** Gate business mutations inside the same Prisma transaction. */
  readonly claimUpload?: (tx: CrudDelegateContainer) => Promise<number>;
  readonly onTaskReminderConsumption?: (
    tx: CrudDelegateContainer,
    identityId: string,
    operation: CrudOperation,
  ) => Promise<void>;
  readonly onGoalReminderConsumption?: CrudBatchHooks['onTaskReminderConsumption'];
  readonly onRoutineScheduleChanged?: (input: {
    readonly identityId: string;
    readonly routineId: string;
  }) => void | Promise<void>;
}

export interface CrudUploadTransaction extends CrudTransaction {
  transactionId: string;
}

export function isCrudUpload(value: unknown): value is CrudUploadTransaction[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (
      typeof item?.transactionId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.transactionId) ||
      ids.has(item.transactionId) ||
      !Array.isArray(item.ops) ||
      !item.ops.length ||
      !item.ops.every(
        (op: CrudOperation) =>
          ['PUT', 'PATCH', 'DELETE'].includes(op?.op) &&
          typeof op.type === 'string' &&
          typeof op.id === 'string',
      )
    )
      return false;
    ids.add(item.transactionId);
  }
  return true;
}

interface UploadInbox {
  createMany(args: {
    data: { id: string; consumer: string; outcome: string }[];
    skipDuplicates: true;
  }): Promise<{ count: number }>;
  findMany(args: {
    where: { consumer: string; id: { in: string[] }; outcome: string };
    select: { id: true };
  }): Promise<{ id: string }[]>;
}

/**
 * PowerSync's queue is ordered. Claim the head first: a concurrent uploader
 * waits for the unique InboxReceipt key and either takes over after rollback
 * or reads the committed prefix. Never mix that prefix with a later conflict:
 * Desktop must retire it before calculating intent from a remaining edit.
 */
export async function executeCrudUpload(
  db: CrudTransactionDatabase,
  identityId: string,
  transactions: CrudUploadTransaction[],
  hooks: Omit<CrudBatchHooks, 'claimUpload'> = {},
) {
  const consumer = 'powersync-crud';
  const ids = transactions.map(({ transactionId }) =>
    createHash('sha256')
      .update(JSON.stringify([identityId, transactionId]))
      .digest('hex'),
  );
  const result = await executeCrudBatch(db, identityId, transactions, {
    ...hooks,
    async claimUpload(tx) {
      const inbox = tx.inboxReceipt as UploadInbox;
      const claim = (keys: string[]) =>
        inbox.createMany({
          data: keys.map((id) => ({ id, consumer, outcome: 'ok' })),
          skipDuplicates: true,
        });
      // Insert before executing any operation. A rejection or a transient failure
      // rolls every receipt back with the business writes.
      if ((await claim([ids[0]!])).count === 1) {
        if (ids.length > 1 && (await claim(ids.slice(1))).count !== ids.length - 1)
          throw new Error('PowerSync upload has a non-contiguous receipt history');
        return 0;
      }
      const seen = new Set(
        (
          await inbox.findMany({
            where: { consumer, id: { in: ids }, outcome: 'ok' },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      if (!seen.size || ids.slice(0, seen.size).some((id) => !seen.has(id)))
        throw new Error('PowerSync upload has a non-contiguous receipt history');
      return seen.size;
    },
  });
  return {
    ...result,
    transactionIds: transactions.slice(0, result.transactionCount).map((tx) => tx.transactionId),
  };
}

/**
 * Apply a batch of CRUD transactions. The batch commits atomically. A
 * permanently invalid row rejects the request (`PowerSyncTransactionRejectedError`)
 * and no operation of its original local transaction is committed; the client
 * quarantines that one transaction and retries the rest. The
 * `onRoutineScheduleChanged` hooks fire after the write phase.
 */
export async function executeCrudBatch(
  db: CrudTransactionDatabase,
  identityId: string,
  transactions: CrudTransaction[],
  hooks: CrudBatchHooks = {},
): Promise<CrudBatchResult> {
  const txCount = transactions.length;
  const opCount = transactions.reduce((count, tx) => count + tx.ops.length, 0);

  const dirtyRoutineIds = new Set<string>();
  const dirtyProfileIds = new Set<string>();
  let dirtyAllRoutines = false;

  for (const transaction of transactions) {
    for (const operation of transaction.ops) {
      // This slice enables an owner-scoped download, not arbitrary client authorship.
      // Reject before opening a transaction so an unsupported batch cannot partly apply.
      if (operation.type === 'profile_import_sync_receipts') {
        throw new PowerSyncNotificationEventWriteForbidden(
          'Profile import sync receipt is read-only',
        );
      }
      if (operation.type === 'profile_import_account_revisions') {
        throw new PowerSyncNotificationEventWriteForbidden(
          'Profile import account revision is read-only',
        );
      }
      if (operation.type === 'profile_import_owner_presence') {
        throw new PowerSyncNotificationEventWriteForbidden(
          'Profile import owner presence is read-only',
        );
      }
      if (
        ['notification_sync_events', 'notification_desktop_cutovers'].includes(operation.type) ||
        (operation.type === 'notifications' &&
          Object.keys(operation.data ?? {}).some(
            (key) => key === 'desktop_historic' || key === 'desktopHistoric',
          ))
      ) {
        throw new PowerSyncNotificationEventWriteForbidden();
      }
      if (operation.type === 'routine_preferences') dirtyAllRoutines = true;
      collectRoutineScheduleDirtyOwner(operation, dirtyRoutineIds, dirtyProfileIds);
    }
  }

  // Resolve existing Profile -> Routine edges before mutation. This preserves
  // dirty-owner knowledge even when a profile DELETE cascades its memberships.
  if (dirtyProfileIds.size > 0 && db.routineProfileMembership) {
    const rows = await db.routineProfileMembership.findMany({
      where: { identityId, profileId: { in: [...dirtyProfileIds] } },
      select: { routineId: true },
    });
    for (const row of rows) dirtyRoutineIds.add(row.routineId);
  }

  logger.info('PowerSync CRUD batch received', {
    identityId,
    transactionCount: txCount,
    operationCount: opCount,
  });

  const factScope = createFactProjectionScope();
  const executeCrudOperation = async (
    tx: CrudDelegateContainer,
    op: CrudOperation,
    next: CrudOperation | undefined,
  ): Promise<void> => {
    const { op: opType, type: tableName, id, data } = op;
    if (isGoalTaskFactTable(tableName)) {
      // ADR-128: contribution facts merge by causal version, outside the
      // Goal aggregate version guard.
      await executeGoalTaskFactCrudOperation(tx, identityId, op, factScope);
      return;
    }
    if (tableName === 'goal_reminder_consumptions') {
      if (opType !== 'PUT' || !hooks?.onGoalReminderConsumption)
        throw new PowerSyncNotificationEventWriteForbidden();
      await hooks.onGoalReminderConsumption(tx, identityId, op);
      return;
    }
    if (tableName === 'task_reminder_consumptions') {
      if (opType !== 'PUT' || !hooks?.onTaskReminderConsumption)
        throw new PowerSyncNotificationEventWriteForbidden();
      await hooks.onTaskReminderConsumption(tx, identityId, op);
      return;
    }
    if (tableName === 'user_preference_records') {
      await executeUserPreferenceCrudOperation(tx, identityId, op);
      return;
    }
    if (tableName === 'relations') {
      await executeRelationCrudOperation(tx as never, identityId, op);
      return;
    }
    if (tableName === 'routine_occurrences') {
      await executeRoutineCompoundCrudOperation(tx as never, identityId, op);
      return;
    }
    if (tableName === 'labels') {
      await executeLabelCrudOperation(tx as never, identityId, op);
      return;
    }
    if (isLabelLinkCrudTable(tableName)) {
      await executeLabelLinkCrudOperation(tx as never, identityId, op);
      return;
    }
    if (isSchedulingReconcileCrudTable(tableName)) {
      await executeSchedulingReconcileCrudOperation(tx as never, identityId, op);
      return;
    }
    if (tableName === 'ai_permission_settings' || tableName === 'ai_permission_rules') {
      const ownerKey = createHash('sha256').update(identityId).digest('hex');
      const validId =
        tableName === 'ai_permission_settings'
          ? id === `${ownerKey}:settings`
          : id.startsWith(`${ownerKey}:rule:`);
      if (!validId) throw new Error('Permission record id is not owner scoped');
      const model = (
        tableName === 'ai_permission_settings' ? tx.aiPermissionSetting : tx.aiPermissionRule
      ) as
        | {
            createMany(args: {
              data: Record<string, unknown>;
              skipDuplicates: true;
            }): Promise<unknown>;
            updateMany(args: {
              where: { id: string; identityId: string };
              data: Record<string, unknown>;
            }): Promise<unknown>;
            deleteMany(args: { where: { id: string; identityId: string } }): Promise<unknown>;
          }
        | undefined;
      if (!model) throw new Error('Permission storage unavailable');
      const record = normalizeCrudData(tableName, data);
      const ownerRecord = { ...record };
      delete ownerRecord.id;
      delete ownerRecord.identityId;
      if (opType === 'PUT') {
        const ownedData = { ...record, id, identityId };
        await model.createMany({ data: ownedData, skipDuplicates: true });
        await model.updateMany({
          where: { id, identityId },
          data: ownedData,
        });
      } else if (opType === 'PATCH') {
        await model.updateMany({
          where: { id, identityId },
          data: ownerRecord,
        });
      } else if (opType === 'DELETE') {
        await model.deleteMany({ where: { id, identityId } });
      }
      return;
    }
    if (tableName === 'ai_permission_audit') {
      const ownerKey = createHash('sha256').update(identityId).digest('hex');
      if (!id.startsWith(`${ownerKey}:audit:`))
        throw new Error('Permission audit id is not owner scoped');
      const auditDelegate = getPrismaDelegate(tx, tableName);
      if (!auditDelegate) throw new Error('Permission audit storage unavailable');
      if (opType === 'PUT') {
        await auditDelegate.upsert({
          where: { id },
          create: { ...normalizeCrudData(tableName, data), id, identityId },
          update: {},
        });
        return;
      }
      if (opType !== 'PATCH' || typeof data?.record_json !== 'string')
        throw new Error('Permission audit records are append-only');
      const auditModel = tx.aiPermissionAudit as {
        findFirst(args: {
          where: { id: string; identityId: string };
          select: { recordJson: true };
        }): Promise<{ recordJson: string } | null>;
        updateMany(args: {
          where: { id: string; identityId: string; recordJson: string };
          data: { recordJson: string };
        }): Promise<unknown>;
      };
      const current = await auditModel.findFirst({
        where: { id, identityId },
        select: { recordJson: true },
      });
      if (!current) throw new Error('Permission audit record not found');
      const before = JSON.parse(current.recordJson) as Record<string, unknown>;
      const after = JSON.parse(data.record_json) as Record<string, unknown>;
      const immutableBefore = { ...before, execution: 'not_started' };
      const immutableAfter = { ...after, execution: 'not_started' };
      if (
        before.execution !== 'not_started' ||
        !['succeeded', 'failed'].includes(String(after.execution)) ||
        JSON.stringify(immutableBefore) !== JSON.stringify(immutableAfter)
      )
        throw new Error('Permission audit execution transition is invalid');
      await auditModel.updateMany({
        where: { id, identityId, recordJson: current.recordJson },
        data: { recordJson: data.record_json },
      });
      return;
    }
    // Attempts are execution facts, not independent edits. The Scheduler writes
    // them with their preceding claim/finish in this same SQLite transaction.
    if (tableName === 'invocation_attempts') return;
    if (
      ROW_VERSION_GUARDED_TABLES.has(tableName) &&
      (opType === 'DELETE' || tableName !== 'ai_conversations')
    ) {
      await executeRowVersionGuardedCrudOperation(tx, identityId, op, next);
      return;
    }
    const delegate = getPrismaDelegate(tx, tableName);

    if (!delegate) {
      // An unmapped synced table is a contract violation, never a no-op: acking
      // it would clear the client queue without persisting the user's edit.
      // The row can never be applied, so it is quarantined as a permanent
      // upload error instead of retrying forever and blocking every later
      // transaction behind it.
      logger.error(`Unsupported table in CRUD operation: ${tableName}`);
      throw new PowerSyncPermanentUploadError(`Unsupported PowerSync CRUD table: ${tableName}`);
    }

    if (tableName === 'routine_interactions') {
      const model = delegate as unknown as {
        findFirst(args: {
          where: Record<string, unknown>;
        }): Promise<Record<string, unknown> | null>;
        upsert(args: Record<string, unknown>): Promise<Record<string, unknown>>;
      };
      const current = await model.findFirst({ where: { id, identityId } });
      const record = buildPutRecord(tableName, identityId, op);
      const isLocal = (row: Record<string, unknown> | null) =>
        typeof row?.metadataJson === 'string' &&
        JSON.parse(row.metadataJson).protocolVersion === 'local-v2';
      if (isLocal(record) || isLocal(current)) {
        if (opType !== 'PUT') throw new Error('Local-v2 routine interactions are immutable');
        const canonical = await model.upsert({
          where: { idempotencyKey: record.idempotencyKey },
          create: record,
          update: {},
        });
        for (const [key, value] of Object.entries(record)) {
          if (key === 'id') continue;
          if (
            JSON.stringify(comparableCrudValue(canonical[key])) !==
            JSON.stringify(comparableCrudValue(value))
          ) {
            throw new Error('Local-v2 routine interaction replay conflicts with immutable fact');
          }
        }
        return;
      }
    }

    if (
      tableName === 'ai_conversations' &&
      (opType === 'PUT' || opType === 'PATCH') &&
      data?.name !== undefined
    ) {
      const record = normalizeCrudData(tableName, data);
      const version =
        typeof record.version === 'number' &&
        Number.isSafeInteger(record.version) &&
        record.version > 0
          ? record.version
          : 3;
      const name = typeof record.name === 'string' ? sanitizeConversationTitle(record.name) : '';
      if (!name) throw new Error('Invalid conversation title');
      if (!delegate.updateMany) throw new Error('Conversation conditional update unavailable');
      if (opType === 'PUT') {
        // Create once; a replay must never replace a newer title or resurrect a tombstone.
        await delegate.upsert({
          where: { id },
          create: { ...record, id, identityId, name, version },
          update: {},
        });
      }
      // Title patches are independent of status/activity and only advance the authoritative revision.
      await delegate.updateMany({
        where: {
          id,
          identityId,
          deletedAt: null,
          version: { lt: version },
        },
        data: {
          name,
          version,
          ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
        },
      });
      if (opType === 'PATCH' && record.status !== undefined) {
        if (!delegate.findFirst) throw new Error('Conversation lookup unavailable');
        const current = await delegate.findFirst({
          where: { id, identityId, deletedAt: null },
          select: { updatedAt: true },
        });
        if (current)
          await delegate.update({
            where: { id, identityId, deletedAt: null },
            data: { status: record.status, updatedAt: current.updatedAt },
          });
      }
      return;
    }

    switch (opType) {
      case 'PUT': {
        await executeGenericPut(delegate, tableName, identityId, op);
        break;
      }

      case 'PATCH': {
        const patchData = normalizeCrudData(tableName, data);
        if (IDENTITY_ID_TABLES.has(tableName)) {
          // Ownership is never editable through a sync patch, even when the
          // client sends the caller's own identity_id back.
          delete patchData.identityId;
        }
        if (Object.keys(patchData).length === 0) break;
        if (
          tableName === 'ai_conversations' &&
          patchData.status !== undefined &&
          patchData.name === undefined &&
          patchData.deletedAt === undefined &&
          patchData.updatedAt === undefined
        ) {
          // PowerSync uploads only changed columns. A state-only patch must
          // not let Prisma's @updatedAt reorder history or revive a deletion.
          if (!delegate.findFirst) throw new Error('Conversation lookup unavailable');
          const current = await delegate.findFirst({
            where: { id, identityId, deletedAt: null },
            select: { updatedAt: true },
          });
          if (!current) break;
          await delegate.update({
            where: { id, identityId, deletedAt: null },
            data: { ...patchData, updatedAt: current.updatedAt },
          });
          break;
        }
        if (IDENTITY_ID_TABLES.has(tableName)) {
          const writer = delegate as unknown as TenantScopedWriter;
          if (typeof writer.updateMany !== 'function') {
            throw new Error(`Tenant-scoped PowerSync write unavailable for ${tableName}`);
          }
          await writer.updateMany({
            where: genericWriteWhere(tableName, id, identityId),
            data: patchData,
          });
          break;
        }
        await delegate.update({
          where: { id },
          data: patchData,
        });
        break;
      }

      case 'DELETE': {
        await delegate.deleteMany({
          where: genericWriteWhere(tableName, id, identityId),
        });
        break;
      }

      default:
        logger.warn(`Unknown CRUD operation type: ${opType}`);
    }
  };

  const replayed = await executeBatchAtomically(
    db,
    identityId,
    transactions,
    async (tx, operation, next) => {
      await executeCrudOperation(tx, operation, next);
      await collectFactProjectionScope(tx, identityId, operation, factScope);
    },
    hooks.claimUpload,
    async (tx) => {
      // ADR-128: derived caches are recomputed from the merged fact set in
      // the same transaction; uploaded absolute values were stripped.
      await projectFactDerivedState(tx, identityId, factScope);
    },
  );
  if (replayed) {
    return {
      transactionCount: replayed,
      operationCount: transactions.slice(0, replayed).reduce((n, tx) => n + tx.ops.length, 0),
    };
  }

  if (dirtyAllRoutines && db.routineDefinition) {
    const rows = await db.routineDefinition.findMany({
      where: { identityId },
      select: { id: true },
    });
    for (const row of rows) dirtyRoutineIds.add(row.id);
  }

  if (hooks.onRoutineScheduleChanged) {
    for (const routineId of [...dirtyRoutineIds].sort()) {
      await hooks.onRoutineScheduleChanged({ identityId, routineId });
    }
  }

  return { transactionCount: txCount, operationCount: opCount };
}

type OperationExecutor = (
  tx: CrudDelegateContainer,
  operation: CrudOperation,
  next: CrudOperation | undefined,
) => Promise<void>;

interface OperationPosition {
  readonly transactionIndex: number;
  readonly operationIndex: number;
  readonly operation: CrudOperation;
}

/**
 * Applies the whole upload in one Prisma transaction. Transient faults and
 * deliberate conflicts roll back everything and keep their existing 409/5xx
 * semantics. A permanent data failure also rolls back everything, then throws
 * `PowerSyncTransactionRejectedError` naming the original local transaction;
 * the client quarantines only that transaction and retries the rest.
 *
 * The pre-flight natural-key lookup can still race a concurrent insert. A
 * P2002 on a natural-key PUT retries the whole local transaction once with a
 * fresh lookup, so the retry keeps the same all-or-nothing boundary.
 */
async function executeBatchAtomically(
  db: CrudTransactionDatabase,
  identityId: string,
  transactions: CrudTransaction[],
  execute: OperationExecutor,
  claimUpload: CrudBatchHooks['claimUpload'],
  afterOperations: (tx: CrudDelegateContainer) => Promise<void>,
): Promise<number> {
  const transactionOperations = transactions.map((transaction) => transaction.ops);
  const operationCount = transactionOperations.reduce(
    (count, operations) => count + operations.length,
    0,
  );
  if (operationCount === 0) return 0;

  let naturalKeyRetryAvailable = true;
  while (true) {
    let failedPosition: OperationPosition | undefined;
    try {
      return await db.$transaction(async (tx) => {
        const replayed = await claimUpload?.(tx);
        if (replayed) return replayed;
        for (const [transactionIndex, operations] of transactionOperations.entries()) {
          for (const [operationIndex, operation] of operations.entries()) {
            failedPosition = { transactionIndex, operationIndex, operation };
            await execute(tx, operation, operations[operationIndex + 1]);
          }
        }
        await afterOperations(tx);
        return 0;
      });
    } catch (error) {
      if (
        naturalKeyRetryAvailable &&
        failedPosition &&
        isUniqueConstraintError(error) &&
        failedPosition.operation.op === 'PUT' &&
        NATURAL_KEY_BY_TABLE[failedPosition.operation.type]
      ) {
        naturalKeyRetryAvailable = false;
        logger.warn('PowerSync CRUD natural-key race, retrying the original transaction', {
          identityId,
          transactionIndex: failedPosition.transactionIndex,
          table: failedPosition.operation.type,
          rowId: failedPosition.operation.id,
        });
        continue;
      }
      if (!isPermanentBatchFailure(error)) throw error;
      if (!failedPosition) throw error;
      throw new PowerSyncTransactionRejectedError(
        failedPosition.transactionIndex,
        transactions.length,
        failedPosition.operationIndex,
        failedPosition.operation,
        isPrismaError(error) ? error.code : undefined,
      );
    }
  }
}

function collectRoutineScheduleDirtyOwner(
  operation: CrudOperation,
  routineIds: Set<string>,
  profileIds: Set<string>,
): void {
  if (operation.type === 'routine_definitions') {
    routineIds.add(operation.id);
    return;
  }
  if (operation.type === 'routine_profiles') {
    profileIds.add(operation.id);
    return;
  }
  if (
    operation.type !== 'routine_profile_memberships' &&
    operation.type !== 'routine_temporary_overrides'
  ) {
    return;
  }

  const data = normalizeCrudData(operation.type, operation.data);
  const old = normalizeCrudData(operation.type, operation.old);
  const routineId = old.routineId ?? data.routineId;
  if (typeof routineId === 'string' && routineId.trim()) routineIds.add(routineId);
}
