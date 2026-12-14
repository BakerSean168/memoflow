import { RETIRED_TASK_SLOT, TaskOccurrenceStatus } from '@memoflow/task-contracts';
import { isDeepStrictEqual } from 'node:util';
import {
  POWERSYNC_VERSION_GUARDED_TABLES,
  type PowerSyncVersionGuardedTable,
} from '@memoflow/powersync-schema';
import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';
import { applyScheduledInvocationPatch } from './scheduled-invocation-crud-executor.js';
import type { CrudDelegateContainer } from './table-mapping.js';

interface RowVersionGuardPolicy {
  readonly delegate: string;
  /** These tables have no Prisma id: the SDK id is for correlating conflicts only. */
  readonly compoundKey?: readonly string[];
  /**
   * Natural business key. When two surfaces independently generate the same
   * logical row they get different `id`s; an upload must converge on the row
   * that already owns the natural key instead of duplicating or overwriting it.
   */
  readonly naturalKey?: readonly string[];
  /**
   * A PUT carrying this revision is deterministic generation from the parent
   * plan, not a user edit. Existence wins: if a row already exists (same id or
   * natural key) it is left untouched instead of being treated as a conflict.
   */
  readonly generationVersion?: number;
  /**
   * PUT is deterministic initialization only (local updates arrive as PATCH);
   * existence wins so a late initialization upload can never reset a row that
   * already executed. The table carries no aggregate `version`.
   */
  readonly insertOnlyPut?: boolean;
  /**
   * ADR-128 simple conflict policy (user ruling 2026-12-13): field-level
   * LWW by server acceptance order, delete tombstone wins, concurrent
   * uncomplete wins over complete. No CAS conflict rejection, so a local
   * conflict never discards unrelated facts in the same batch.
   */
  readonly simpleConflict?: boolean;
}

/**
 * Guard policy per version-guarded table.
 *
 * The key set is the shared `POWERSYNC_VERSION_GUARDED_TABLES` declaration, so
 * the server guard and the Desktop conflict recovery can never drift apart:
 * adding a table to the shared list without a policy here is a type error, and
 * a policy for a table outside the list does not compile.
 */
const ROW_VERSION_GUARD_POLICIES: Record<PowerSyncVersionGuardedTable, RowVersionGuardPolicy> = {
  goals: { delegate: 'goal', simpleConflict: true },
  task_plans: { delegate: 'taskPlan', simpleConflict: true },
  // TaskOccurrence: the Pending row of a given date is generated independently
  // on the cloud and on each Desktop. An offline generation upload must never
  // roll a cloud Completed occurrence back to Pending (issue #1360, finding 01).
  task_occurrences: {
    delegate: 'taskOccurrence',
    naturalKey: ['planId', 'occurrenceKey'],
    generationVersion: 1,
    simpleConflict: true,
  },
  // Every other synced table carrying an aggregate `version` (issue #1361,
  // finding 05): without the guard a stale offline upload overwrote the
  // winning write last-write-wins. Natural keys mirror @@unique constraints
  // so independently generated rows converge instead of colliding.
  schedules: { delegate: 'schedule' },
  routine_definitions: { delegate: 'routineDefinition' },
  routine_preferences: { delegate: 'routinePreference', naturalKey: [] },
  routine_profiles: { delegate: 'routineProfile' },
  routine_profile_memberships: {
    delegate: 'routineProfileMembership',
    compoundKey: ['profileId', 'routineId'],
  },
  routine_temporary_overrides: { delegate: 'routineTemporaryOverride', compoundKey: ['routineId'] },
  routine_protocol_definitions: { delegate: 'routineProtocolDefinition' },
  routine_protocol_sessions: { delegate: 'routineProtocolSession' },
  notifications: { delegate: 'notification', naturalKey: ['idempotencyKey'] },
  notification_preferences: { delegate: 'notificationPreference', naturalKey: [] },
  // Only hard deletes. Title/archive changes keep the bespoke conversation guard.
  ai_conversations: { delegate: 'aiConversation' },
  // Scheduler initialization PUT must never reset an executed invocation
  // (issue #1361, finding 05); execution transitions arrive as PATCH.
  scheduled_invocations: {
    delegate: 'scheduledInvocation',
    naturalKey: ['ownerType', 'ownerId', 'schedulingKey'],
    insertOnlyPut: true,
  },
};

/**
 * Uplink row-version guard for rows that carry an authoritative `version`
 * aggregate revision.
 *
 * PowerSync uploads only changed columns, and every local domain write already
 * advances `version` by exactly one, so an upload that carries `version` states
 * the revision it was derived from plus one. The server applies the write only
 * when the stored revision is still behind that value; otherwise the upload is
 * stale and must fail loudly instead of overwriting the winning write.
 *
 * See ADR-125 (PowerSync uplink row version guard).
 */
export const ROW_VERSION_GUARDED_TABLES: ReadonlySet<string> = new Set(
  POWERSYNC_VERSION_GUARDED_TABLES,
);

function isVersionGuardedTable(tableName: string): tableName is PowerSyncVersionGuardedTable {
  return ROW_VERSION_GUARDED_TABLES.has(tableName);
}

export type RowVersionConflictReason = 'stale_version' | 'row_missing';

export class PowerSyncRowVersionConflictError extends Error {
  readonly code = 'row_version_conflict';

  constructor(
    readonly table: string,
    readonly rowId: string,
    readonly operation: CrudOperation['op'],
    readonly incomingVersion: number | null,
    readonly currentVersion: number | null,
    readonly reason: RowVersionConflictReason,
  ) {
    super(
      `Row version conflict on ${table}/${rowId}: incoming ${
        incomingVersion === null ? 'unversioned' : `v${String(incomingVersion)}`
      }, stored ${currentVersion === null ? 'none' : `v${String(currentVersion)}`}`,
    );
    this.name = 'PowerSyncRowVersionConflictError';
  }
}

interface VersionedRowDelegate {
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  createMany(args: {
    data: Record<string, unknown>;
    skipDuplicates: true;
  }): Promise<{ count: number }>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  findFirst(args: { where: Record<string, unknown> }): Promise<Record<string, unknown> | null>;
}

function getVersionedDelegate(
  tx: CrudDelegateContainer,
  tableName: PowerSyncVersionGuardedTable,
): VersionedRowDelegate {
  const modelName = ROW_VERSION_GUARD_POLICIES[tableName].delegate;
  const value = modelName ? tx[modelName] : undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    !('createMany' in value) ||
    typeof value.createMany !== 'function' ||
    !('updateMany' in value) ||
    typeof value.updateMany !== 'function' ||
    !('findFirst' in value) ||
    typeof value.findFirst !== 'function'
  ) {
    throw new Error(`Prisma delegate for version-guarded table ${tableName} is unavailable`);
  }
  return value as VersionedRowDelegate;
}

function requireVersion(value: unknown, tableName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`Invalid ${tableName} row version in upload: ${String(value)}`);
  }
  return value;
}

/**
 * Normalizes a value for replay comparison: Prisma returns `Date` where the
 * client uploads an ISO string.
 */
function comparable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        comparable(item),
      ]),
    );
  }
  return value;
}

/**
 * A replayed upload (lost 2xx response, at-least-once delivery) already landed.
 * Treat it as success only when every column it carries is already stored.
 */
function isAppliedReplay(data: Record<string, unknown>, current: Record<string, unknown>): boolean {
  return Object.entries(data).every(([key, value]) =>
    isDeepStrictEqual(comparable(value), comparable(current[key])),
  );
}

async function readCurrent(
  delegate: VersionedRowDelegate,
  identityId: string,
  id: string,
): Promise<{ version: number | null; row: Record<string, unknown> } | null> {
  const row = await delegate.findFirst({ where: { id, identityId } });
  if (!row) return null;
  return { version: typeof row.version === 'number' ? row.version : null, row };
}

/**
 * Finds the stored row that owns an upload's natural key within the uploading
 * identity, if any. Returns null when a key component is missing (a nullable
 * component cannot participate in uniqueness).
 */
async function findByNaturalKey(
  delegate: VersionedRowDelegate,
  identityId: string,
  naturalKey: readonly string[],
  record: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const where: Record<string, unknown> = { identityId };
  for (const field of naturalKey) {
    const value = record[field];
    if (value === undefined || value === null) return null;
    where[field] = value;
  }
  return delegate.findFirst({ where });
}

/**
 * Applies a versioned write when the stored revision is still behind the
 * upload; a byte-identical replay is accepted; anything else is a conflict.
 */
async function applyVersionCas(
  delegate: VersionedRowDelegate,
  identityId: string,
  tableName: string,
  rowId: string,
  record: Record<string, unknown>,
  version: number,
): Promise<void> {
  const applied = await delegate.updateMany({
    where: { id: rowId, identityId, version: { lt: version } },
    data: record,
  });
  if (applied.count === 1) return;
  const after = await readCurrent(delegate, identityId, rowId);
  if (after && isAppliedReplay(record, after.row)) return;
  throw new PowerSyncRowVersionConflictError(
    tableName,
    rowId,
    'PUT',
    version,
    after?.version ?? null,
    after ? 'stale_version' : 'row_missing',
  );
}

/**
 * A retired slot only reopens for evidence that the slot was really executed
 * after the schedule withdrew it. Pending/Missed/Skipped are ordinary
 * versioned echoes of the pre-withdrawal plan and must not resurrect it;
 * regeneration is a separate explicit projection (`applySlotProjection`).
 */
function isRetiredSlotReopen(status: unknown): boolean {
  return status === TaskOccurrenceStatus.Completed || status === TaskOccurrenceStatus.InProgress;
}

/**
 * ADR-128 simple merge for fact-sync tables. Server acceptance order is the
 * LWW order (never device clocks); a delete tombstone beats late edits; for
 * occurrences a stale transition is dropped and a concurrent uncomplete
 * (same based-on version) beats a complete.
 */
async function applySimpleMerge(
  delegate: VersionedRowDelegate,
  identityId: string,
  tableName: string,
  rowId: string,
  data: Record<string, unknown>,
  incomingVersion: number,
): Promise<void> {
  for (;;) {
    const current = await readCurrent(delegate, identityId, rowId);
    if (!current)
      throw new PowerSyncRowVersionConflictError(
        tableName,
        rowId,
        'PATCH',
        incomingVersion,
        null,
        'row_missing',
      );
    const currentVersion = current.version ?? 0;
    const occurrence = tableName === 'task_occurrences';
    const retired = occurrence && current.row.status === RETIRED_TASK_SLOT;
    if (occurrence && data.deletedAt != null) {
      // A versioned removal is an explicit user exception. It supersedes
      // schedule-only retirement in either order, and is permanent even if
      // another device recorded further transitions before seeing it.
      if (!retired && current.row.deletedAt != null) return;
      const removed = await delegate.updateMany({
        where: { id: rowId, identityId, version: currentVersion, status: current.row.status },
        data: {
          deletedAt: data.deletedAt,
          version: Math.max(currentVersion + 1, incomingVersion),
          ...(retired ? { status: TaskOccurrenceStatus.Pending } : {}),
        },
      });
      if (removed.count === 1) return;
      continue;
    }
    if (retired) {
      // Withdrawal is not deletion: a concurrent execution of that slot wins
      // in either upload order. Only a real execution transition can reopen
      // it. A plain versioned Pending/Missed/Skipped upload is the offline
      // echo of a slot the schedule already withdrew, so it must not revive
      // the slot (or flip the plan outcome to Failed); regeneration reopens
      // through the explicit `applySlotProjection` Pending path instead.
      if (incomingVersion <= currentVersion || !isRetiredSlotReopen(data.status)) return;
    } else if (current.row.deletedAt != null && data.deletedAt == null) {
      return; // Permanent user tombstones always win.
    }
    if (occurrence) {
      if (incomingVersion < currentVersion) return;
      if (incomingVersion === currentVersion) {
        if (
          current.row.status === TaskOccurrenceStatus.Pending &&
          data.status === TaskOccurrenceStatus.Completed
        )
          return; // concurrent undo wins
        if (
          current.row.status === TaskOccurrenceStatus.Completed &&
          data.status === TaskOccurrenceStatus.Completed
        )
          // Two devices completed the same occurrence from the same revision:
          // the completion is one causal fact, so the first accepted one owns
          // it. That is exactly how the contribution fact merges (a causal tie
          // never overrides), keeping the execution evidence and its
          // measurement consistent regardless of upload order. A replay of the
          // losing completion stays a no-op; it can never flip the winner.
          return;
      }
    }
    const applied = await delegate.updateMany({
      where: {
        id: rowId,
        identityId,
        ...(occurrence ? { version: currentVersion, status: current.row.status } : {}),
      },
      data: {
        ...data,
        identityId,
        version: Math.max(currentVersion, incomingVersion),
        ...(retired ? { deletedAt: null } : {}),
      },
    });
    if (!occurrence || applied.count === 1) return;
    // A concurrent command changed this slot between read and conditional
    // write. Re-evaluate the exact winning state, not the user's command.
  }
}

async function applyCreate(
  delegate: VersionedRowDelegate,
  identityId: string,
  operation: CrudOperation,
  tableName: PowerSyncVersionGuardedTable,
): Promise<void> {
  const record: Record<string, unknown> = {
    ...normalizeCrudData(tableName, operation.data),
    id: operation.id,
    identityId,
  };
  const policy = ROW_VERSION_GUARD_POLICIES[tableName];
  if (policy.insertOnlyPut) {
    // Only the initial state is a projection. A PUT cannot create an already
    // claimed or executed invocation, even under a previously unused key.
    if (
      record.status !== 'pending' ||
      (record.attemptCount ?? 0) !== 0 ||
      (record.fencingToken ?? 0) !== 0 ||
      record.nextAttemptAt != null ||
      record.claimToken != null ||
      record.claimExpiresAt != null
    )
      return;
    if (policy.naturalKey) {
      const existing = await findByNaturalKey(delegate, identityId, policy.naturalKey, record);
      if (existing) return;
    }
    await delegate.createMany({ data: record, skipDuplicates: true });
    return;
  }
  const version = requireVersion(record.version, tableName);

  // Deterministic generation (e.g. an offline TaskOccurrence Pending row):
  // existence wins for both the same id and any row already owning the natural
  // key. Never rewrite an execution fact with initialization data.
  if (policy.generationVersion !== undefined && version === policy.generationVersion) {
    if (policy.naturalKey) {
      const existing = await findByNaturalKey(delegate, identityId, policy.naturalKey, record);
      if (existing) return;
    }
    // PostgreSQL ON CONFLICT DO NOTHING keeps the enclosing batch transaction
    // healthy; if a concurrent insert won, keep its row.
    await delegate.createMany({ data: record, skipDuplicates: true });
    return;
  }

  // User execution-state change: apply as a versioned write.
  const inserted = await delegate.createMany({ data: record, skipDuplicates: true });
  if (inserted.count === 1) return;

  const current = await readCurrent(delegate, identityId, operation.id);
  if (current) {
    if (policy?.simpleConflict) {
      await applySimpleMerge(delegate, identityId, tableName, operation.id, record, version);
    } else {
      await applyVersionCas(delegate, identityId, tableName, operation.id, record, version);
    }
    return;
  }

  // createMany also skips on a natural-key unique violation when the server
  // generated the same logical row under a different id. Converge on that row.
  if (policy.naturalKey) {
    const canonical = await findByNaturalKey(delegate, identityId, policy.naturalKey, record);
    if (canonical && typeof canonical.id === 'string' && canonical.id !== operation.id) {
      if (policy?.simpleConflict) {
        await applySimpleMerge(
          delegate,
          identityId,
          tableName,
          canonical.id,
          { ...record, id: canonical.id },
          version,
        );
      } else {
        await applyVersionCas(
          delegate,
          identityId,
          tableName,
          canonical.id,
          { ...record, id: canonical.id },
          version,
        );
      }
      return;
    }
  }

  throw new Error(
    `Versioned row ${tableName}/${operation.id} insert was skipped but no stored row exists`,
  );
}

/**
 * Schedule-only changes do not advance the execution clock. The observed
 * revision comes from the PowerSync trigger, never from the upload clock.
 * An already executed, removed or newer slot is a successful no-op, so an
 * offline cleanup cannot reject the plan edit or other facts in the batch.
 */
async function applySlotProjection(
  delegate: VersionedRowDelegate,
  identityId: string,
  operation: CrudOperation,
  patch: Record<string, unknown>,
): Promise<void> {
  const base = operation.old;
  if (base?.identity_id !== identityId)
    throw new PowerSyncPermanentUploadError('Missing observed Task slot owner');
  const version = trackedRevision(operation, base.version);
  const key = { id: operation.id, identityId, version, status: base.status };
  if (
    !('status' in patch || 'deletedAt' in patch) &&
    (base.status === TaskOccurrenceStatus.Pending ||
      base.status === TaskOccurrenceStatus.InProgress)
  ) {
    // Plan-only moves share the execution clock. A concurrent transition
    // wins even when its upload follows the schedule edit.
    const data: Record<string, unknown> = {};
    for (const field of ['scheduleDate', 'scheduleTiming', 'importanceSnapshot', 'updatedAt']) {
      if (patch[field] !== undefined) data[field] = patch[field];
    }
    await delegate.updateMany({ where: { ...key, deletedAt: null }, data });
    return;
  }
  if (
    patch.status === RETIRED_TASK_SLOT &&
    patch.deletedAt != null &&
    (base.status === TaskOccurrenceStatus.Pending ||
      base.status === TaskOccurrenceStatus.InProgress)
  ) {
    await delegate.updateMany({
      where: { ...key, deletedAt: null },
      data: { status: RETIRED_TASK_SLOT, deletedAt: patch.deletedAt },
    });
    return;
  }
  if (
    base.status !== RETIRED_TASK_SLOT ||
    patch.status !== TaskOccurrenceStatus.Pending ||
    patch.deletedAt !== null
  )
    throw new PowerSyncPermanentUploadError('Invalid Task slot projection');
  const data: Record<string, unknown> = {
    status: TaskOccurrenceStatus.Pending,
    deletedAt: null,
    actualStartAt: null,
  };
  for (const field of [
    'scheduleDate',
    'scheduleTiming',
    'importanceSnapshot',
    'checklistState',
    'updatedAt',
  ]) {
    if (patch[field] !== undefined) data[field] = patch[field];
  }
  await delegate.updateMany({ where: key, data });
}

async function applyPatch(
  delegate: VersionedRowDelegate,
  identityId: string,
  operation: CrudOperation,
  tableName: PowerSyncVersionGuardedTable,
): Promise<void> {
  const patchData = normalizeCrudData(tableName, operation.data);
  if (Object.keys(patchData).length === 0) {
    // Only derived columns were uploaded (ADR-128); nothing to apply.
    return;
  }
  if (patchData.version === undefined || patchData.version === null) {
    if (tableName === 'task_occurrences') {
      await applySlotProjection(delegate, identityId, operation, patchData);
      return;
    }
    // Auxiliary column writes (goal status projection, task-plan tombstones)
    // do not advance the aggregate revision; they keep single-column
    // last-write-wins semantics and never touch `version`.
    const applied = await delegate.updateMany({
      where: { id: operation.id, identityId },
      data: patchData,
    });
    if (applied.count === 1) return;
    throw new PowerSyncRowVersionConflictError(
      tableName,
      operation.id,
      'PATCH',
      null,
      null,
      'row_missing',
    );
  }

  const incomingVersion = requireVersion(patchData.version, tableName);
  if (ROW_VERSION_GUARD_POLICIES[tableName]?.simpleConflict) {
    await applySimpleMerge(
      delegate,
      identityId,
      tableName,
      operation.id,
      patchData,
      incomingVersion,
    );
    return;
  }
  const applied = await delegate.updateMany({
    where: { id: operation.id, identityId, version: { lt: incomingVersion } },
    data: { ...patchData, identityId },
  });
  if (applied.count === 1) return;

  const current = await readCurrent(delegate, identityId, operation.id);
  if (!current) {
    throw new PowerSyncRowVersionConflictError(
      tableName,
      operation.id,
      'PATCH',
      incomingVersion,
      null,
      'row_missing',
    );
  }
  if (isAppliedReplay(patchData, current.row)) return;
  throw new PowerSyncRowVersionConflictError(
    tableName,
    operation.id,
    'PATCH',
    incomingVersion,
    current.version,
    'stale_version',
  );
}

function trackedRevision(operation: CrudOperation, version: unknown): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new PowerSyncPermanentUploadError(
      `Invalid ${operation.type} row version in tracked values`,
    );
  }
  return version;
}

/**
 * Composite PUT is an insert, never an unconditional upsert. PATCH and
 * DELETE compare the revision captured by the original local transaction.
 * The read after a failed conditional write is diagnostic only.
 */
async function applyTrackedWrite(
  delegate: VersionedRowDelegate,
  identityId: string,
  operation: CrudOperation,
  compoundKey: readonly string[] | undefined,
): Promise<void> {
  const { op, type, id } = operation;
  const data = normalizeCrudData(type, operation.data);
  const source = op === 'PUT' ? data : normalizeCrudData(type, operation.old);
  const key: Record<string, unknown> = { identityId };
  if (!compoundKey) key.id = id;
  for (const field of compoundKey ?? []) {
    const value = source[field];
    if (typeof value !== 'string' || !value.trim())
      throw new PowerSyncPermanentUploadError(`Routine PowerSync CRUD requires ${field}`);
    if (data[field] !== undefined && data[field] !== value)
      throw new PowerSyncPermanentUploadError(`Routine PowerSync CRUD cannot mutate ${field}`);
    key[field] = value;
    delete data[field];
  }
  delete data.id;
  delete data.identityId;
  let incoming: number;
  if (op === 'PUT') {
    incoming = trackedRevision(operation, data.version);
    if (
      (await delegate.createMany({ data: { ...data, ...key }, skipDuplicates: true })).count === 1
    )
      return;
  } else {
    const expected = trackedRevision(operation, operation.old?.version);
    const where = { ...key, version: expected };
    if (op === 'DELETE') {
      if (typeof delegate.deleteMany !== 'function')
        throw new Error('Conditional deletion unavailable');
      incoming = expected;
      if ((await delegate.deleteMany({ where })).count === 1) return;
    } else {
      incoming = trackedRevision(operation, data.version);
      if (incoming !== expected + 1)
        throw new PowerSyncPermanentUploadError(
          `Invalid ${type} revision: version must advance by one`,
        );
      delete data.createdAt;
      if ((await delegate.updateMany({ where, data })).count === 1) return;
    }
  }
  const current = await delegate.findFirst({ where: key });
  if (op !== 'DELETE' && current && isAppliedReplay(data, current)) return;
  throw new PowerSyncRowVersionConflictError(
    type,
    id,
    op,
    incoming,
    typeof current?.version === 'number' ? current.version : null,
    current ? 'stale_version' : 'row_missing',
  );
}

/**
 * Applies a version-guarded upload without routing it through the generic
 * last-write-wins upsert/update path.
 */
export async function executeRowVersionGuardedCrudOperation(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  next?: CrudOperation,
): Promise<void> {
  if (!isVersionGuardedTable(operation.type)) {
    throw new TypeError(`Table ${operation.type} is not version-guarded`);
  }
  const tableName = operation.type;
  if (tableName === 'scheduled_invocations' && operation.op !== 'PUT') {
    // Owners retire work via supersede; a hard delete would cascade to history.
    if (operation.op === 'PATCH')
      await applyScheduledInvocationPatch(tx, identityId, operation, next);
    return;
  }
  const delegate = getVersionedDelegate(tx, tableName);
  const { compoundKey, simpleConflict } = ROW_VERSION_GUARD_POLICIES[tableName];
  if (operation.op === 'DELETE' && simpleConflict) {
    // ADR-128: definitions keep a delete-wins tombstone. Explicit occurrence removal
    // targets the exact observed execution. Schedule withdrawals are PATCH
    // projections (applySlotProjection) and must never use this delete path.
    const expected = trackedRevision(operation, operation.old?.version);
    const where = { identityId, id: operation.id, deletedAt: null };
    const deletedAt = new Date();
    if (tableName === 'task_occurrences') {
      const status = operation.old?.status;
      if (typeof status !== 'string' || !status)
        throw new PowerSyncPermanentUploadError('Missing tracked occurrence status');
      await delegate.updateMany({
        where: { ...where, version: expected, status },
        data: { deletedAt, version: expected + 1 },
      });
    } else {
      await delegate.updateMany({ where, data: { deletedAt, version: { increment: 1 } } });
    }
    return;
  }
  if (operation.op === 'DELETE' || compoundKey) {
    await applyTrackedWrite(delegate, identityId, operation, compoundKey);
    return;
  }
  if (operation.op === 'PUT') {
    await applyCreate(delegate, identityId, operation, tableName);
    return;
  }
  await applyPatch(delegate, identityId, operation, tableName);
}
