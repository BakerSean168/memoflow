import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';

interface CountResult {
  readonly count: number;
}

interface RoutineOccurrenceCrudDelegate {
  findFirst(args: {
    where: { id: string; identityId: string };
    select: { idempotencyKey: true };
  }): Promise<{ idempotencyKey: string } | null>;
  findUnique(args: {
    where: { idempotencyKey: string };
    select: {
      id: true;
      identityId: true;
      routineId: true;
      occurrenceKey: true;
      status: true;
      triggerKind: true;
      resolutionState: true;
      resolvedAt: true;
      resolutionKind: true;
      becameDueAt: true;
      scheduledFor: true;
    };
  }): Promise<ExistingRoutineOccurrence | null>;
  upsert(args: {
    where: { idempotencyKey: string };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<CountResult>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<CountResult>;
}

interface ExistingRoutineOccurrence {
  id: string;
  identityId: string;
  routineId: string;
  occurrenceKey: string;
  status: string;
  triggerKind: string;
  resolutionState: string;
  resolvedAt: string | Date | null;
  resolutionKind: string | null;
  becameDueAt: string | Date;
  scheduledFor: string | Date | null;
}

const OCCURRENCE_SELECT = {
  id: true,
  identityId: true,
  routineId: true,
  occurrenceKey: true,
  status: true,
  triggerKind: true,
  resolutionState: true,
  resolvedAt: true,
  resolutionKind: true,
  becameDueAt: true,
  scheduledFor: true,
} as const;

const TERMINAL_RESOLUTION_STATES: ReadonlySet<string> = new Set([
  'Satisfied',
  'Skipped',
  'Expired',
]);

interface RoutineOccurrenceDatabase {
  readonly routineOccurrence?: RoutineOccurrenceCrudDelegate;
}

// Memberships and overrides belong to the shared row-version guard.
// Occurrences alone converge on a terminal business fact, not a revision.
export async function executeRoutineCompoundCrudOperation(
  db: RoutineOccurrenceDatabase,
  identityId: string,
  operation: CrudOperation,
): Promise<void> {
  if (operation.type === 'routine_occurrences') {
    const delegate = db.routineOccurrence;
    if (!delegate) throw new Error('RoutineOccurrence Prisma delegate is unavailable');
    await executeOccurrence(delegate, identityId, operation);
    return;
  }

  throw new Error(`Unsupported Routine compound CRUD table: ${operation.type}`);
}

async function executeOccurrence(
  delegate: RoutineOccurrenceCrudDelegate,
  identityId: string,
  operation: CrudOperation,
): Promise<void> {
  const data = normalizeCrudData(operation.type, operation.data);
  const old = normalizeCrudData(operation.type, operation.old);

  if (operation.op === 'PUT') {
    const idempotencyKey = requiredString(
      data.idempotencyKey ?? old.idempotencyKey,
      'idempotencyKey',
    );
    assertKeyNotMutated('idempotencyKey', idempotencyKey, data.idempotencyKey);
    const existing = await delegate.findUnique({
      where: { idempotencyKey },
      select: OCCURRENCE_SELECT,
    });
    if (existing && existing.identityId !== identityId) {
      throw occurrenceUnavailable(operation.id);
    }
    if (existing && existing.id !== operation.id) {
      assertOccurrenceKeysMatch(existing, data);
    }
    const create = { ...data, id: operation.id, identityId };
    const mutable = withoutKeys(data, [
      'id',
      'identityId',
      'routineId',
      'occurrenceKey',
      'idempotencyKey',
      'createdAt',
    ]);
    if (!existing) {
      await delegate.upsert({ where: { idempotencyKey }, create, update: {} });
      // A concurrent first writer may have landed a different completion anchor.
      // Reconcile the terminal fact to the canonical (earliest) instant.
      const inserted = await delegate.findUnique({
        where: { idempotencyKey },
        select: OCCURRENCE_SELECT,
      });
      if (inserted && inserted.resolutionState !== 'Open') {
        await convergeTerminalOccurrence(delegate, identityId, idempotencyKey, inserted, data);
      }
      return;
    }
    if (existing.resolutionState !== 'Open') {
      await convergeTerminalOccurrence(delegate, identityId, idempotencyKey, existing, data);
      return;
    }
    if (isTerminalResolutionState(data.resolutionState)) {
      const result = await delegate.updateMany({
        where: { identityId, idempotencyKey, resolutionState: 'Open' },
        data: withoutElapsedSchedule(mutable, existing),
      });
      if (result.count !== 1) {
        await convergeRacedOccurrence(delegate, identityId, idempotencyKey, data, operation.id);
      }
      return;
    }
    if (existing.status === 'running' && isTerminalExecutionStatus(data.status)) {
      const result = await delegate.updateMany({
        where: { identityId, idempotencyKey, status: 'running' },
        data: withoutElapsedSchedule(mutable, existing),
      });
      if (result.count !== 1) {
        await convergeRacedOccurrence(delegate, identityId, idempotencyKey, data, operation.id);
      }
    }
    await convergeOpenElapsedOccurrence(delegate, identityId, idempotencyKey, existing, data);
    return;
  }

  // Changed-column PATCHes may target a legacy device-local id. Resolve the
  // business key from tracked values before falling back to the stored row.
  const occurrenceKey = data.occurrenceKey ?? old.occurrenceKey;
  const payloadKey =
    data.idempotencyKey ??
    old.idempotencyKey ??
    (typeof occurrenceKey === 'string' && occurrenceKey.trim().length > 0
      ? buildIdempotencyKeyString({ identityId, source: 'routine', occurrenceKey })
      : undefined);
  const idempotencyKey =
    typeof payloadKey === 'string' && payloadKey.trim().length > 0
      ? payloadKey
      : (
          await delegate.findFirst({
            where: { id: operation.id, identityId },
            select: { idempotencyKey: true },
          })
        )?.idempotencyKey;

  if (idempotencyKey === undefined) {
    if (operation.op === 'DELETE') return;
    const mutable = withoutKeys(data, [
      'id',
      'identityId',
      'routineId',
      'occurrenceKey',
      'idempotencyKey',
      'createdAt',
    ]);
    const result = await delegate.updateMany({
      where: { id: operation.id, identityId },
      data: mutable,
    });
    assertOccurrenceUpdated(result, operation.id);
    return;
  }

  assertKeyNotMutated('idempotencyKey', idempotencyKey, data.idempotencyKey);
  const stableWhere = { identityId, idempotencyKey };
  const existing = await delegate.findUnique({
    where: { idempotencyKey },
    select: OCCURRENCE_SELECT,
  });
  if (existing && existing.identityId !== identityId) {
    throw occurrenceUnavailable(operation.id);
  }
  if (!existing) {
    if (operation.op === 'DELETE') return;
    const mutable = withoutKeys(data, [
      'id',
      'identityId',
      'routineId',
      'occurrenceKey',
      'idempotencyKey',
      'createdAt',
    ]);
    const result = await delegate.updateMany({
      where: { id: operation.id, identityId },
      data: mutable,
    });
    assertOccurrenceUpdated(result, operation.id);
    return;
  }

  if (operation.op === 'DELETE') {
    await delegate.deleteMany({ where: stableWhere });
    return;
  }
  if (existing.id !== operation.id) assertOccurrenceKeysMatch(existing, data);
  if (existing.resolutionState !== 'Open') {
    await convergeTerminalOccurrence(delegate, identityId, idempotencyKey, existing, data);
    return;
  }
  if (existing.status !== 'running' && data.status === 'running') return;
  const mutable = withoutElapsedSchedule(
    withoutKeys(data, [
      'id',
      'identityId',
      'routineId',
      'occurrenceKey',
      'idempotencyKey',
      'createdAt',
    ]),
    existing,
  );
  if (isTerminalResolutionState(data.resolutionState)) {
    const result = await delegate.updateMany({
      where: { identityId, idempotencyKey, resolutionState: 'Open' },
      data: mutable,
    });
    if (result.count !== 1) {
      await convergeRacedOccurrence(delegate, identityId, idempotencyKey, data, operation.id);
    }
    return;
  }
  const result = await delegate.updateMany({ where: stableWhere, data: mutable });
  if (result.count !== 1) {
    await convergeRacedOccurrence(delegate, identityId, idempotencyKey, data, operation.id);
    return;
  }
  await convergeOpenElapsedOccurrence(delegate, identityId, idempotencyKey, existing, data);
}

/**
 * Elapsed next-generation rows are derived from the completed occurrence's
 * anchor. Devices that completed offline at different instants insert the same
 * business key; without this convergence the surviving row could keep the later
 * instant. Move only the scheduling anchor, and only earlier, so upload order
 * cannot decide it.
 */
async function convergeOpenElapsedOccurrence(
  delegate: RoutineOccurrenceCrudDelegate,
  identityId: string,
  idempotencyKey: string,
  existing: ExistingRoutineOccurrence,
  data: Record<string, unknown>,
): Promise<void> {
  if (existing.triggerKind !== 'Elapsed' || existing.resolutionState !== 'Open') return;
  const incomingDue = instantMs(data.becameDueAt);
  const existingDue = instantMs(existing.becameDueAt);
  if (incomingDue == null || existingDue == null || incomingDue >= existingDue) return;
  const update: Record<string, unknown> = { becameDueAt: new Date(incomingDue) };
  const incomingScheduled = instantMs(data.scheduledFor);
  const existingScheduled = instantMs(existing.scheduledFor);
  if (
    incomingScheduled != null &&
    (existingScheduled == null || incomingScheduled < existingScheduled)
  ) {
    update.scheduledFor = new Date(incomingScheduled);
  }
  await delegate.updateMany({
    where: {
      identityId,
      idempotencyKey,
      resolutionState: 'Open',
      becameDueAt: { gt: new Date(incomingDue) },
    },
    data: update,
  });
}

function withoutElapsedSchedule(
  mutable: Record<string, unknown>,
  existing: ExistingRoutineOccurrence,
): Record<string, unknown> {
  if (existing.triggerKind !== 'Elapsed') return mutable;
  const result = { ...mutable };
  delete result.becameDueAt;
  delete result.scheduledFor;
  return result;
}

/**
 * Applies the canonical scheduling anchor to an already-terminal occurrence.
 *
 * Business terminal state (`resolutionState`/`resolutionKind`) is immutable:
 * duplicate, conflicting, or late uploads can never reopen or re-decide it.
 * Only the completion instant may move earlier, which makes two offline
 * completions converge to the same anchor regardless of upload order.
 */
async function convergeTerminalOccurrence(
  delegate: RoutineOccurrenceCrudDelegate,
  identityId: string,
  idempotencyKey: string,
  existing: ExistingRoutineOccurrence,
  data: Record<string, unknown>,
): Promise<void> {
  const incomingState = data.resolutionState;
  if (incomingState !== undefined && incomingState !== existing.resolutionState) return;
  const incomingKind = data.resolutionKind;
  if (
    incomingKind !== undefined &&
    incomingKind !== null &&
    incomingKind !== existing.resolutionKind
  ) {
    return;
  }
  const incomingMs = instantMs(data.resolvedAt);
  const existingMs = instantMs(existing.resolvedAt);
  if (incomingMs == null || existingMs == null || incomingMs >= existingMs) return;
  await delegate.updateMany({
    where: {
      identityId,
      idempotencyKey,
      resolutionState: existing.resolutionState,
      ...(existing.resolutionKind == null ? {} : { resolutionKind: existing.resolutionKind }),
      resolvedAt: { gt: new Date(incomingMs) },
    },
    data: { resolvedAt: new Date(incomingMs) },
  });
}

async function convergeRacedOccurrence(
  delegate: RoutineOccurrenceCrudDelegate,
  identityId: string,
  idempotencyKey: string,
  data: Record<string, unknown>,
  rowId: string,
): Promise<void> {
  const raced = await delegate.findUnique({
    where: { idempotencyKey },
    select: OCCURRENCE_SELECT,
  });
  // The row is gone or belongs to another identity: no retry of this upload
  // can ever apply it, so reject the one local transaction (HTTP 422) and let
  // the client quarantine it instead of wedging its whole queue on a 500.
  if (!raced || raced.identityId !== identityId) throw occurrenceUnavailable(rowId);
  if (raced.resolutionState !== 'Open') {
    await convergeTerminalOccurrence(delegate, identityId, idempotencyKey, raced, data);
    return;
  }
  // A duplicate terminal execution status already landed; a terminal
  // resolution still has to apply, so that case stays retryable below.
  if (
    isTerminalExecutionStatus(raced.status) &&
    isTerminalExecutionStatus(data.status) &&
    !isTerminalResolutionState(data.resolutionState)
  ) {
    return;
  }
  // Still Open under this identity: a concurrent writer is mid-flight and a
  // whole-batch retry can converge, so keep the retryable failure.
  throw new Error(`Routine occurrence is unavailable for this identity (rowId=${rowId})`);
}

function instantMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isTerminalResolutionState(value: unknown): boolean {
  return typeof value === 'string' && TERMINAL_RESOLUTION_STATES.has(value);
}

/**
 * A PATCH whose target row does not exist on the server (locally generated
 * occurrence whose PUT never landed, or a row removed server-side) can never
 * apply on retry. Reject it as permanent upload data so the batch executor
 * answers 422 for that one local transaction and the client quarantines only
 * it, instead of a 500 that rolls back and retries the whole queue forever.
 */
function occurrenceUnavailable(rowId: string): PowerSyncPermanentUploadError {
  return new PowerSyncPermanentUploadError(
    `Routine occurrence is unavailable for this identity (rowId=${rowId})`,
  );
}

function assertOccurrenceUpdated(result: CountResult, rowId: string): void {
  if (result.count !== 1) throw occurrenceUnavailable(rowId);
}

function isTerminalExecutionStatus(value: unknown): boolean {
  return value === 'succeeded' || value === 'skipped';
}

function assertOccurrenceKeysMatch(
  existing: { routineId: string; occurrenceKey: string },
  data: Record<string, unknown>,
): void {
  assertKeyNotMutated('routineId', existing.routineId, data.routineId);
  assertKeyNotMutated('occurrenceKey', existing.occurrenceKey, data.occurrenceKey);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PowerSyncPermanentUploadError(`Routine PowerSync CRUD requires ${field}`);
  }
  return value;
}

function assertKeyNotMutated(field: string, current: string, candidate: unknown): void {
  if (candidate !== undefined && candidate !== current) {
    throw new PowerSyncPermanentUploadError(`Routine PowerSync CRUD cannot mutate ${field}`);
  }
}

function withoutKeys(
  data: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const result = { ...data };
  for (const key of keys) delete result[key];
  return result;
}
