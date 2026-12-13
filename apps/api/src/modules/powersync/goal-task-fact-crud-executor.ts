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

import { GoalRecord, KeyResultProgress } from '@memoflow/goal';
import { GoalRecordAuthorship, GoalRecordSourceType } from '@memoflow/goal-contracts';
import { projectEvaluatedStatus, TaskPlanOutcomeEvaluator, TaskPlanSchedule } from '@memoflow/task';
import {
  TaskGoalBindingTrigger,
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

/** Upserts a retraction marker; only a newer sourceVersion wins. */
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
  await markers.create({
    data: {
      id: GoalRecord.retractionId(identityId, marker.sourceType as never, marker.sourceId),
      identityId,
      sourceType: marker.sourceType,
      sourceId: marker.sourceId,
      sourceVersion: marker.sourceVersion,
      retractedAt: marker.retractedAt,
    },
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
  if (record.retractedAt != null || versionOf(record) > versionOf(marker)) return;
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
    if (incomingVersion < existingVersion || existing.retractedAt != null) return;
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
  if (existing.retractedAt != null && incomingVersion <= existingVersion) {
    return; // late apply must not resurrect a retracted contribution
  }
  if (incomingVersion < existingVersion) return;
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
  const occurrences = await delegate(tx, 'taskOccurrence').findMany({
    where: { planId, identityId },
  });
  const schedule = TaskPlanSchedule.create(parsePersistedTaskPlanSchedule(plan.schedule));
  const outcome = outcomeEvaluator.evaluate(
    { outcome: plan.outcome as never, schedule },
    occurrences.map((row) => ({
      slotDate: String(row.occurrenceKey).slice(
        String(row.occurrenceKey).lastIndexOf(':') + 1,
      ) as never,
      status: row.status as never,
      deletedAt: row.deletedAt ? new Date(row.deletedAt as string).getTime() : null,
    })),
    createTimeContext({ timeZone: 'UTC' }),
  );
  const settlementVersion =
    occurrences.reduce((sum, row) => sum + (typeof row.version === 'number' ? row.version : 0), 0) +
    (typeof plan.version === 'number' ? plan.version : 0);

  const status = projectEvaluatedStatus(String(plan.status), outcome);
  const open = outcome === TaskPlanOutcome.Open;
  if (outcome !== plan.outcome || status !== plan.status || open !== (plan.closedAt == null)) {
    await delegate(tx, 'taskPlan').updateMany({
      where: { id: planId, identityId },
      data: {
        outcome,
        status,
        closedAt: open ? null : (plan.closedAt ?? new Date()),
        ...(outcome === TaskPlanOutcome.Abandoned ? {} : { abandonedReason: null }),
      },
    });
  }

  const goalId = typeof plan.goalId === 'string' ? plan.goalId : null;
  const keyResultId = typeof plan.keyResultId === 'string' ? plan.keyResultId : null;
  if (!goalId || !keyResultId) return;
  scope.keyResultIds.add(keyResultId);

  if (
    plan.goalProgressMode === 'Fixed' &&
    plan.goalProgressTrigger === TaskGoalBindingTrigger.PlanCompletion &&
    typeof plan.goalRecordValue === 'number'
  ) {
    await materializeContribution(tx, identityId, {
      sourceType: GoalRecordSourceType.TaskPlan,
      sourceId: planId,
      sourceVersion: settlementVersion,
      active: outcome === TaskPlanOutcome.Succeeded,
      goalId,
      keyResultId,
      value: plan.goalRecordValue,
      note: `任务计划完成: ${String(plan.name ?? '')}`,
    });
  }

  if (
    plan.goalProgressMode === 'Fixed' &&
    plan.goalProgressTrigger === TaskGoalBindingTrigger.EachCompletion &&
    typeof plan.goalRecordValue === 'number'
  ) {
    for (const occurrence of occurrences) {
      if (occurrence.deletedAt != null) continue;
      await materializeContribution(tx, identityId, {
        sourceType: GoalRecordSourceType.TaskOccurrence,
        sourceId: String(occurrence.id),
        sourceVersion: typeof occurrence.version === 'number' ? occurrence.version : 0,
        active: occurrence.status === TaskOccurrenceStatus.Completed,
        goalId,
        keyResultId,
        value: plan.goalRecordValue,
        note: `任务实例完成: ${String(plan.name ?? '')}`,
      });
    }
  }
}

/**
 * Ensures the deterministic contribution fact matches the merged fact set:
 * created/reactivated when the source is effectively complete, tombstoned
 * when it is not. Existing facts with a newer causal version win.
 */
async function materializeContribution(
  tx: CrudDelegateContainer,
  identityId: string,
  input: {
    sourceType: string;
    sourceId: string;
    sourceVersion: number;
    active: boolean;
    goalId: string;
    keyResultId: string;
    value: number;
    note: string;
  },
): Promise<void> {
  const records = delegate(tx, 'goalRecord');
  const existing = await records.findFirst({
    where: { identityId, sourceType: input.sourceType, sourceId: input.sourceId },
  });
  const marker = await findMarker(tx, identityId, input.sourceType, input.sourceId);
  const now = new Date().toISOString();

  if (!input.active) {
    if (existing && existing.retractedAt == null && versionOf(existing) <= input.sourceVersion) {
      await mergeMarker(tx, identityId, {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceVersion: input.sourceVersion,
        retractedAt: now,
      });
      await records.update({
        where: { id: existing.id },
        data: { retractedAt: now, sourceVersion: input.sourceVersion },
      });
    }
    return;
  }

  if (marker && versionOf(marker) >= input.sourceVersion) return;
  if (existing) {
    if (existing.retractedAt != null && versionOf(existing) < input.sourceVersion) {
      await records.update({
        where: { id: existing.id },
        data: {
          goalId: input.goalId,
          keyResultId: input.keyResultId,
          value: input.value,
          note: input.note,
          retractedAt: null,
          sourceVersion: input.sourceVersion,
          recordedAt: now,
        },
      });
    }
    return;
  }
  await records.create({
    data: {
      id: GoalRecord.contributionId(identityId, input.sourceType as never, input.sourceId),
      identityId,
      goalId: input.goalId,
      keyResultId: input.keyResultId,
      value: input.value,
      note: input.note,
      authorship: GoalRecordAuthorship.TaskAutomatic,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceVersion: input.sourceVersion,
      retractedAt: null,
      recordedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  });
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
