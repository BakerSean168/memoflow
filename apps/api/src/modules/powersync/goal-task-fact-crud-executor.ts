/**
 * Goal/Task fact-sync upload merge + derived projection (ADR-128).
 *
 * Contribution records and retraction markers are append-only facts merged
 * by causal sourceVersion, never by last-write-wins and never inside the
 * Goal aggregate version guard. After a batch merges, the server recomputes
 * the derived caches (KR currentValue, TaskPlan outcome) from the merged
 * fact set and materializes any missing deterministic contribution fact, so
 * two devices that each completed one occurrence converge even though
 * neither saw the plan succeed locally. The cloud merges facts; it does not
 * re-execute task completion commands.
 */

import { GoalRecord, KeyResultProgress, taskContributionMetadata } from '@memoflow/goal';
import { GoalRecordSourceType, type GoalRecordSourceTypeValue } from '@memoflow/goal-contracts';
import {
  TASK_PAUSE_ACTION,
  taskOccurrenceSlotDate,
  parseTaskPauseWindow,
  hasFiniteRecurrence,
  planSettlementFacts,
  taskGoalSettlement,
  projectEvaluatedStatus,
  TaskPlanOutcomeEvaluator,
  TaskPlanSchedule,
} from '@memoflow/task';
import {
  TaskGoalBindingTrigger,
  TaskGoalSettlementSourceType,
  RETIRED_TASK_SLOT,
  TaskOccurrenceResultSchema,
  TaskOccurrenceResultKind,
  TaskOccurrenceStatus,
  TaskPlanOutcome,
  parsePersistedTaskPlanSchedule,
} from '@memoflow/task-contracts';
import { createTimeContext } from '@memoflow/time';
import { normalizeCrudData } from './crud-normalization.js';
import type { CrudOperation } from './crud-executor.js';
import type { CrudDelegateContainer } from './table-mapping.js';

export interface FactProjectionScope {
  readonly keyResultIds: Set<string>;
  readonly planIds: Set<string>;
}

export function createFactProjectionScope(): FactProjectionScope {
  return { keyResultIds: new Set(), planIds: new Set() };
}

const FACT_TABLES = new Set(['goal_records', 'goal_contribution_retractions']);

export function isGoalTaskFactTable(tableName: string): boolean {
  return FACT_TABLES.has(tableName);
}

type Row = Record<string, unknown>;

interface FactDelegate {
  findFirst(args: { where: Row }): Promise<Row | null>;
  findMany(args: Record<string, unknown>): Promise<Row[]>;
  create(args: { data: Row }): Promise<Row>;
  createMany(args: { data: Row; skipDuplicates: true }): Promise<{ count: number }>;
  update(args: { where: Row; data: Row }): Promise<Row>;
  updateMany(args: { where: Row; data: Row }): Promise<{ count: number }>;
  deleteMany(args: { where: Row }): Promise<{ count: number }>;
}

function delegate(tx: CrudDelegateContainer, name: string): FactDelegate {
  const value = tx[name];
  if (!value || typeof value !== 'object') {
    throw new Error(`Prisma delegate ${name} is unavailable for fact sync`);
  }
  return value as unknown as FactDelegate;
}

function hasDelegate(tx: CrudDelegateContainer, name: string): boolean {
  const value = tx[name] as Record<string, unknown> | undefined;
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.findFirst === 'function' &&
    typeof value.findMany === 'function'
  );
}

function versionOf(row: Row | null | undefined): number {
  const value = row?.sourceVersion;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

async function findRecord(
  tx: CrudDelegateContainer,
  identityId: string,
  id: string,
  sourceType: unknown,
  sourceId: unknown,
): Promise<Row | null> {
  const records = delegate(tx, 'goalRecord');
  const byId = await records.findFirst({ where: { id, identityId } });
  if (byId) return byId;
  if (typeof sourceType === 'string' && typeof sourceId === 'string') {
    return records.findFirst({ where: { identityId, sourceType, sourceId } });
  }
  return null;
}

async function findMarker(
  tx: CrudDelegateContainer,
  identityId: string,
  sourceType: string,
  sourceId: string,
): Promise<Row | null> {
  return delegate(tx, 'goalContributionRetraction').findFirst({
    where: { identityId, sourceType, sourceId },
  });
}

/**
 * Upserts a retraction marker; only a newer sourceVersion wins.
 *
 * Two devices may retract the same occurrence concurrently, so the pre-flight
 * lookup can miss on both sides and a plain `create` would raise P2002 on the
 * natural key (identityId, sourceType, sourceId). That error is classified as
 * permanent and would quarantine the whole local transaction, dropping the
 * sibling uncomplete/facts it carried. `createMany({skipDuplicates})` turns the
 * losing insert into a no-op and the follow-up read merges causally onto the
 * row that won, so both uploads succeed and exactly one tombstone exists.
 */
async function mergeMarker(
  tx: CrudDelegateContainer,
  identityId: string,
  marker: {
    sourceType: string;
    sourceId: string;
    sourceVersion: number;
    retractedAt: unknown;
  },
): Promise<void> {
  const markers = delegate(tx, 'goalContributionRetraction');
  const existing = await findMarker(tx, identityId, marker.sourceType, marker.sourceId);
  if (existing) {
    if (versionOf(existing) >= marker.sourceVersion) return;
    await markers.update({
      where: { id: existing.id },
      data: { sourceVersion: marker.sourceVersion, retractedAt: marker.retractedAt },
    });
    return;
  }
  await markers.createMany({
    data: {
      id: GoalRecord.retractionId(identityId, marker.sourceType as never, marker.sourceId),
      identityId,
      sourceType: marker.sourceType,
      sourceId: marker.sourceId,
      sourceVersion: marker.sourceVersion,
      retractedAt: marker.retractedAt,
    },
    skipDuplicates: true,
  });
  // A concurrent insert may have won between the lookup and the insert; merge
  // onto the surviving row instead of assuming our payload was stored.
  const stored = await findMarker(tx, identityId, marker.sourceType, marker.sourceId);
  if (!stored || versionOf(stored) >= marker.sourceVersion) return;
  await markers.update({
    where: { id: stored.id },
    data: { sourceVersion: marker.sourceVersion, retractedAt: marker.retractedAt },
  });
}

/** Tombstones the matching contribution when the marker is causally newer. */
async function applyMarkerToRecord(
  tx: CrudDelegateContainer,
  identityId: string,
  sourceType: string,
  sourceId: string,
  scope: FactProjectionScope,
): Promise<void> {
  const marker = await findMarker(tx, identityId, sourceType, sourceId);
  if (!marker) return;
  const record = await delegate(tx, 'goalRecord').findFirst({
    where: { identityId, sourceType, sourceId },
  });
  if (!record) return;
  if (typeof record.keyResultId === 'string') scope.keyResultIds.add(record.keyResultId);
  if (
    versionOf(record) > versionOf(marker) ||
    (record.retractedAt != null && versionOf(record) === versionOf(marker))
  )
    return;
  await delegate(tx, 'goalRecord').update({
    where: { id: record.id },
    data: { retractedAt: marker.retractedAt, sourceVersion: versionOf(marker) },
  });
}

async function executeGoalRecordOperation(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  scope: FactProjectionScope,
): Promise<void> {
  const records = delegate(tx, 'goalRecord');
  const data = normalizeCrudData('goal_records', operation.data);
  const existing = await findRecord(tx, identityId, operation.id, data.sourceType, data.sourceId);
  if (existing && typeof existing.keyResultId === 'string') {
    scope.keyResultIds.add(existing.keyResultId);
  }
  if (typeof data.keyResultId === 'string') scope.keyResultIds.add(data.keyResultId);

  if (operation.op === 'DELETE') {
    if (!existing) return;
    if (existing.sourceType == null) {
      await records.deleteMany({ where: { id: existing.id, identityId } });
      return;
    }
    // Task contributions tombstone instead of hard-deleting (ADR-128).
    const now = new Date().toISOString();
    await mergeMarker(tx, identityId, {
      sourceType: String(existing.sourceType),
      sourceId: String(existing.sourceId),
      sourceVersion: versionOf(existing),
      retractedAt: now,
    });
    if (existing.retractedAt == null) {
      await records.update({ where: { id: existing.id }, data: { retractedAt: now } });
    }
    return;
  }

  const isTaskFact = typeof data.sourceType === 'string' && typeof data.sourceId === 'string';

  const sourceType = data.sourceType ?? existing?.sourceType;
  const sourceId = data.sourceId ?? existing?.sourceId;
  // Both direct uploads and historical settlement projections enter here.
  // KeyResult's required (goalId, identityId) FK proves the parent exists.
  // Discard stale targets without retracting a newer binding of the same source.
  if (typeof sourceType === 'string' && typeof sourceId === 'string') {
    const keyResultId = data.keyResultId ?? existing?.keyResultId;
    const goalId = data.goalId ?? existing?.goalId;
    if (typeof keyResultId !== 'string') return;
    const target = await delegate(tx, 'keyResult').findFirst({
      where: { id: keyResultId, identityId, ...(typeof goalId === 'string' ? { goalId } : {}) },
    });
    if (!target) return;
  }
  if (
    sourceType === GoalRecordSourceType.TaskOccurrence &&
    typeof sourceId === 'string' &&
    data.retractedAt == null &&
    hasDelegate(tx, 'taskOccurrence')
  ) {
    // A delayed outbox apply may have a higher local sequence than a
    // concurrent removal. No new transition can revive a permanent slot.
    const slot = await delegate(tx, 'taskOccurrence').findFirst({
      where: { identityId, id: sourceId },
    });
    if (slot?.deletedAt != null && slot.status !== RETIRED_TASK_SLOT) {
      data.retractedAt = slot.deletedAt;
      data.sourceVersion = Math.max(versionOf(data), versionOf(existing), Number(slot.version));
      await mergeMarker(tx, identityId, {
        sourceType,
        sourceId,
        sourceVersion: versionOf(data),
        retractedAt: slot.deletedAt,
      });
    }
  }
  if (!existing) {
    if (operation.op === 'PATCH') return; // fact not uploaded yet; PUT will carry it
    const record: Row = { ...data, id: operation.id, identityId };
    if (isTaskFact && record.retractedAt == null) {
      const marker = await findMarker(
        tx,
        identityId,
        String(data.sourceType),
        String(data.sourceId),
      );
      if (marker && versionOf(marker) >= versionOf(record)) {
        record.retractedAt = marker.retractedAt;
        record.sourceVersion = versionOf(marker);
      }
    }
    await records.create({ data: record });
    return;
  }

  if (!isTaskFact && existing.sourceType == null) {
    // Manual measurement: user-owned row, ordinary update semantics.
    const patch = { ...data };
    delete patch.id;
    delete patch.identityId;
    await records.update({ where: { id: existing.id }, data: patch });
    return;
  }

  // Task contribution fact: merge by causal version only.
  const incomingVersion = versionOf(data);
  const existingVersion = versionOf(existing);
  const incomingRetracted = data.retractedAt != null;
  if (incomingRetracted) {
    if (
      incomingVersion < existingVersion ||
      (existing.retractedAt != null && incomingVersion === existingVersion)
    )
      return;
    await records.update({
      where: { id: existing.id },
      data: {
        retractedAt: data.retractedAt,
        sourceVersion: Math.max(incomingVersion, existingVersion),
        ...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
      },
    });
    return;
  }
  if (incomingVersion <= existingVersion) return; // idempotent replay; a tie never overrides a tombstone
  const marker = await findMarker(
    tx,
    identityId,
    String(existing.sourceType),
    String(existing.sourceId),
  );
  if (marker && versionOf(marker) >= incomingVersion) return;
  const patch: Row = {
    sourceVersion: Math.max(incomingVersion, existingVersion),
    retractedAt: null,
  };
  // A newer completion may carry a new binding snapshot (reactivation).
  for (const field of [
    'goalId',
    'keyResultId',
    'value',
    'note',
    'authorship',
    'recordedAt',
    'updatedAt',
  ]) {
    if (data[field] !== undefined) patch[field] = data[field];
  }
  await records.update({ where: { id: existing.id }, data: patch });
}

async function executeRetractionOperation(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  scope: FactProjectionScope,
): Promise<void> {
  if (operation.op === 'DELETE') return; // markers are append-only
  const data = normalizeCrudData('goal_contribution_retractions', operation.data);
  const sourceType = String(data.sourceType ?? '');
  const sourceId = String(data.sourceId ?? '');
  if (!sourceType || !sourceId) return;
  await mergeMarker(tx, identityId, {
    sourceType,
    sourceId,
    sourceVersion: versionOf(data),
    retractedAt: data.retractedAt ?? new Date().toISOString(),
  });
  await applyMarkerToRecord(tx, identityId, sourceType, sourceId, scope);
}

export async function executeGoalTaskFactCrudOperation(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  scope: FactProjectionScope,
): Promise<void> {
  if (operation.type === 'goal_records') {
    await executeGoalRecordOperation(tx, identityId, operation, scope);
    return;
  }
  await executeRetractionOperation(tx, identityId, operation, scope);
}

/** Records which derived projections a non-fact operation may have changed. */
export async function collectFactProjectionScope(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  scope: FactProjectionScope,
): Promise<void> {
  if (operation.type === 'task_plans') {
    scope.planIds.add(operation.id);
    return;
  }
  if (operation.type === 'key_results') {
    scope.keyResultIds.add(operation.id);
    return;
  }
  if (operation.type === 'task_plan_history') {
    const row = await delegate(tx, 'taskPlanHistory').findFirst({
      where: { id: operation.id, identityId, action: TASK_PAUSE_ACTION },
    });
    if (typeof row?.planId === 'string') scope.planIds.add(row.planId);
    return;
  }
  if (operation.type === 'task_occurrences') {
    const data = normalizeCrudData('task_occurrences', operation.data);
    if (typeof data.planId === 'string') {
      scope.planIds.add(data.planId);
      return;
    }
    const row = await delegate(tx, 'taskOccurrence').findFirst({
      where: { id: operation.id, identityId },
    });
    if (row && typeof row.planId === 'string') scope.planIds.add(row.planId);
  }
}

const outcomeEvaluator = new TaskPlanOutcomeEvaluator();

async function projectPlan(
  tx: CrudDelegateContainer,
  identityId: string,
  planId: string,
  scope: FactProjectionScope,
): Promise<void> {
  if (!hasDelegate(tx, 'taskPlan') || !hasDelegate(tx, 'taskOccurrence')) return;
  const plan = await delegate(tx, 'taskPlan').findFirst({ where: { id: planId, identityId } });
  if (!plan || plan.deletedAt != null) return;
  // Match Task repository reads: retired schedule projections are not
  // execution facts and must not inflate the plan settlement clock.
  const occurrences = (
    await delegate(tx, 'taskOccurrence').findMany({
      where: { planId, identityId },
    })
  ).filter((row) => row.status !== RETIRED_TASK_SLOT);
  const schedule = TaskPlanSchedule.create(parsePersistedTaskPlanSchedule(plan.schedule));
  const outcome = outcomeEvaluator.evaluate(
    { outcome: plan.outcome as never, schedule },
    occurrences.map((row) => ({
      slotDate: taskOccurrenceSlotDate(String(row.occurrenceKey), row.scheduleDate as never),
      status: row.status as never,
      deletedAt: row.deletedAt ? new Date(row.deletedAt as string).getTime() : null,
    })),
    createTimeContext({ timeZone: 'UTC' }),
    hasFiniteRecurrence(schedule)
      ? (
          await delegate(tx, 'taskPlanHistory').findMany({
            where: { identityId, planId, action: TASK_PAUSE_ACTION },
          })
        ).map((row) => parseTaskPauseWindow(row.changes))
      : [],
  );
  const facts = occurrences.map((row) => ({
    id: String(row.id),
    version: Number(row.version),
    status: row.status,
    deletedAt: row.deletedAt,
    result:
      row.result == null ? null : TaskOccurrenceResultSchema.parse(JSON.parse(String(row.result))),
  }));
  const planFact = planSettlementFacts(facts);

  const status = projectEvaluatedStatus(String(plan.status), outcome);
  const open = outcome === TaskPlanOutcome.Open;
  if (outcome !== plan.outcome || status !== plan.status || open !== (plan.closedAt == null)) {
    await delegate(tx, 'taskPlan').updateMany({
      where: { id: planId, identityId },
      data: {
        outcome,
        status,
        closedAt: open ? null : (plan.closedAt ?? new Date(planFact.recordedAt ?? Date.now())),
        ...(outcome === TaskPlanOutcome.Abandoned ? {} : { abandonedReason: null }),
      },
    });
  }

  // A plan edit must never redirect a historical contribution or turn a
  // formerly unbound completion into a measurement. Read terminal facts only.
  const planSettlement =
    outcome === TaskPlanOutcome.Succeeded
      ? taskGoalSettlement(planFact.snapshot, TaskGoalBindingTrigger.PlanCompletion)
      : null;
  const undo = facts.some((f) => f.status === TaskOccurrenceStatus.Pending && f.version > 1);
  // Explicit abandonment is the user's revocation of any automatic plan
  // success (ADR-128 revoke-first), so it always leaves an equivalent causal
  // tombstone at the current settlement revision instead of depending on
  // whether the stored outcome happened to read Succeeded before the abandon
  // upload arrived. Completion uploads after an abandon therefore cannot
  // resurrect a PlanCompletion contribution.
  const retractPlanSettlement =
    undo || outcome === TaskPlanOutcome.Abandoned || plan.outcome === TaskPlanOutcome.Succeeded;
  if (planSettlement || retractPlanSettlement) {
    await materializeContribution(tx, identityId, scope, {
      sourceType: GoalRecordSourceType.TaskPlan,
      sourceId: planId,
      sourceVersion: planFact.version,
      settlement: planSettlement,
      recordedAt: planFact.recordedAt,
    });
  }

  for (const fact of facts) {
    const completion =
      fact.deletedAt == null &&
      fact.status === TaskOccurrenceStatus.Completed &&
      fact.result?.kind === TaskOccurrenceResultKind.Completed
        ? fact.result
        : null;
    const settlement = taskGoalSettlement(
      completion?.goalSnapshot,
      TaskGoalBindingTrigger.EachCompletion,
    );
    // A retained removal has the same causal effect on its original
    // measurement as an uncomplete, even if the last state was terminal.
    if (
      !settlement &&
      fact.deletedAt == null &&
      !(fact.version > 1 && fact.status === TaskOccurrenceStatus.Pending)
    )
      continue;
    await materializeContribution(tx, identityId, scope, {
      sourceType: GoalRecordSourceType.TaskOccurrence,
      sourceId: fact.id,
      sourceVersion: fact.version,
      settlement,
      recordedAt: completion?.recordedAt,
    });
  }
}

/** Rebuild through the same causal merge as an uploaded GoalRecord. */
async function materializeContribution(
  tx: CrudDelegateContainer,
  identityId: string,
  scope: FactProjectionScope,
  input: {
    sourceType: GoalRecordSourceTypeValue;
    sourceId: string;
    sourceVersion: number;
    settlement: ReturnType<typeof taskGoalSettlement>;
    recordedAt: number | undefined;
  },
): Promise<void> {
  const { sourceType, sourceId, sourceVersion, settlement, recordedAt } = input;
  if (!settlement) {
    await mergeMarker(tx, identityId, {
      sourceType,
      sourceId,
      sourceVersion,
      retractedAt: new Date().toISOString(),
    });
    await applyMarkerToRecord(tx, identityId, sourceType, sourceId, scope);
    return;
  }
  if (recordedAt == null) throw new Error('Task settlement lacks a terminal fact timestamp');
  const source =
    sourceType === GoalRecordSourceType.TaskPlan
      ? TaskGoalSettlementSourceType.TaskPlan
      : TaskGoalSettlementSourceType.TaskOccurrence;
  const { note, authorship } = taskContributionMetadata(settlement, source);
  const instant = new Date(recordedAt).toISOString();
  await executeGoalRecordOperation(
    tx,
    identityId,
    {
      op: 'PUT',
      type: 'goal_records',
      id: GoalRecord.contributionId(identityId, sourceType, sourceId),
      data: {
        goal_id: settlement.goalId,
        key_result_id: settlement.keyResultId,
        value: settlement.value,
        note: note ?? null,
        authorship,
        source_type: sourceType,
        source_id: sourceId,
        source_version: sourceVersion,
        retracted_at: null,
        recorded_at: instant,
        created_at: instant,
        updated_at: instant,
      },
    },
    scope,
  );
}

async function projectKeyResult(
  tx: CrudDelegateContainer,
  identityId: string,
  keyResultId: string,
): Promise<void> {
  if (!hasDelegate(tx, 'keyResult') || !hasDelegate(tx, 'goalRecord')) return;
  const keyResult = await delegate(tx, 'keyResult').findFirst({
    where: { id: keyResultId, identityId },
  });
  if (!keyResult) return;
  const records = await delegate(tx, 'goalRecord').findMany({
    where: { identityId, keyResultId, retractedAt: null },
    orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
  });
  const progress = KeyResultProgress.fromDTO({
    initialValue: Number(keyResult.initialValue ?? 0),
    currentValue: Number(keyResult.currentValue ?? 0),
    targetValue: Number(keyResult.targetValue ?? 0),
    aggregationMethod: keyResult.aggregationMethod as never,
    unit: typeof keyResult.unit === 'string' ? keyResult.unit : null,
    trackingBaseValue: Number(keyResult.trackingBaseValue ?? 0),
  } as never);
  const nextValue = progress.recalculateFromHistory(
    records.map((row) => Number(row.value ?? 0)),
  ).currentValue;
  if (nextValue !== keyResult.currentValue) {
    await delegate(tx, 'keyResult').updateMany({
      where: { id: keyResultId, identityId },
      data: { currentValue: nextValue },
    });
  }
}

/** Recomputes derived caches from the merged fact set, inside the batch tx. */
export async function projectFactDerivedState(
  tx: CrudDelegateContainer,
  identityId: string,
  scope: FactProjectionScope,
): Promise<void> {
  for (const planId of scope.planIds) {
    await projectPlan(tx, identityId, planId, scope);
  }
  for (const keyResultId of scope.keyResultIds) {
    await projectKeyResult(tx, identityId, keyResultId);
  }
}
