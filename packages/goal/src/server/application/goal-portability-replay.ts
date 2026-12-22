import { GoalStatus, type GoalPortableDefinitionV3 } from '@memoflow/goal-contracts';
import type { GoalPortabilitySnapshot } from './goal-portability.application.port';
import {
  deterministicKeyResultId,
  deterministicRecordId,
  deterministicReviewId,
} from './goal-portability-ids';

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export async function assertExistingGoalMatchesPortableDefinition(
  existing: GoalPortabilitySnapshot,
  goal: GoalPortableDefinitionV3,
  resolvedLabelIds: readonly string[],
): Promise<void> {
  assertLifecycleCanConverge(existing, goal);
  const conflict = (field: string): never => {
    throw new Error(
      `goals@3 deterministic target conflicts with portable definition ${goal.ref}: ${field}`,
    );
  };

  if (existing.name !== goal.name) conflict('name');
  if (existing.summary !== goal.summary) conflict('summary');
  if (stableJson(existing.start) !== stableJson(goal.start)) conflict('start');
  if (stableJson(existing.target) !== stableJson(goal.target)) conflict('target');
  if (stableJson(existing.reminderConfig) !== stableJson(goal.reminderConfig)) {
    conflict('reminderConfig');
  }
  if (
    !sameStringSet(
      existing.labels.map((label) => label.id),
      resolvedLabelIds,
    )
  ) {
    conflict('labels');
  }

  const existingKeyResults = [...existing.keyResults].sort((a, b) => a.sortOrder - b.sortOrder);
  if (existingKeyResults.length !== goal.keyResults.length) conflict('keyResults.length');

  for (const [index, portableKeyResult] of goal.keyResults.entries()) {
    const current = existingKeyResults[index];
    if (!current) conflict(`keyResults[${index}]`);
    if (
      current.id !== (await deterministicKeyResultId(existing.identityId, portableKeyResult.ref))
    ) {
      conflict(`keyResults[${index}].id`);
    }
    if (current.title !== portableKeyResult.title) conflict(`keyResults[${index}].title`);
    if (current.description !== portableKeyResult.description) {
      conflict(`keyResults[${index}].description`);
    }
    if (current.progress.aggregationMethod !== portableKeyResult.calculationMethod) {
      conflict(`keyResults[${index}].calculationMethod`);
    }
    if (current.progress.initialValue !== portableKeyResult.initialValue) {
      conflict(`keyResults[${index}].initialValue`);
    }
    if (current.progress.currentValue !== portableKeyResult.currentValue) {
      conflict(`keyResults[${index}].currentValue`);
    }
    if (current.progress.trackingBaseValue !== portableKeyResult.trackingBaseValue) {
      conflict(`keyResults[${index}].trackingBaseValue`);
    }
    if (current.progress.targetValue !== portableKeyResult.targetValue) {
      conflict(`keyResults[${index}].targetValue`);
    }
    if (stableJson(current.target) !== stableJson(portableKeyResult.target)) {
      conflict(`keyResults[${index}].target`);
    }
    if (current.progress.unit !== portableKeyResult.unit) conflict(`keyResults[${index}].unit`);
    if (current.weight !== portableKeyResult.weight) conflict(`keyResults[${index}].weight`);
  }

  const records = [...existing.records].sort((a, b) => {
    const byRecordedAt = Number(a.recordedAt) - Number(b.recordedAt);
    return byRecordedAt || String(a.id).localeCompare(String(b.id));
  });
  if (records.length !== goal.records.length) conflict('records.length');
  for (const [index, portableRecord] of goal.records.entries()) {
    const current = records[index];
    if (!current) conflict(`records[${index}]`);
    if (
      String(current.id) !== (await deterministicRecordId(existing.identityId, portableRecord.ref))
    ) {
      conflict(`records[${index}].id`);
    }
    if (
      String(current.keyResultId) !==
      (await deterministicKeyResultId(existing.identityId, portableRecord.keyResultRef))
    ) {
      conflict(`records[${index}].keyResultId`);
    }
    if (
      current.value !== portableRecord.value ||
      current.note !== portableRecord.note ||
      Number(current.recordedAt) !== portableRecord.recordedAt
    ) {
      conflict(`records[${index}]`);
    }
  }
  const reviews = [...existing.reviews].sort(
    (a, b) =>
      Number(a.reviewedAt) - Number(b.reviewedAt) || String(a.id).localeCompare(String(b.id)),
  );
  if (reviews.length !== goal.reviews.length) conflict('reviews.length');
  for (const [index, portableReview] of goal.reviews.entries()) {
    const current = reviews[index];
    if (!current) conflict(`reviews[${index}]`);
    if (
      String(current.id) !== (await deterministicReviewId(existing.identityId, portableReview.ref))
    ) {
      conflict(`reviews[${index}].id`);
    }
    const currentContext = current.systemContext;
    const portableContext = portableReview.systemContext;
    const normalizedContext = {
      ...currentContext,
      keyResults: currentContext.keyResults.map((keyResult) => ({
        keyResultRef: String(keyResult.keyResultId),
        title: keyResult.title,
        unit: keyResult.unit,
        startPercentage: keyResult.startPercentage,
        endPercentage: keyResult.endPercentage,
        deltaPercentage: keyResult.deltaPercentage,
        trend: keyResult.trend,
      })),
    };
    const portableKeyResults = await Promise.all(
      portableContext.keyResults.map(async (keyResult) => ({
        keyResultRef: await deterministicKeyResultId(existing.identityId, keyResult.keyResultRef),
        title: keyResult.title,
        unit: keyResult.unit,
        startPercentage: keyResult.startPercentage,
        endPercentage: keyResult.endPercentage,
        deltaPercentage: keyResult.deltaPercentage,
        trend: keyResult.trend,
      })),
    );
    const comparablePortableContext = {
      ...portableContext,
      signals: await Promise.all(
        portableContext.signals.map(async (signal) =>
          signal.kind === 'key-result-movement'
            ? {
                ...signal,
                evidence: await Promise.all(
                  signal.evidence.map(async ({ keyResultRef, ...item }) => ({
                    ...item,
                    keyResultId: await deterministicKeyResultId(existing.identityId, keyResultRef),
                  })),
                ),
              }
            : signal,
        ),
      ),
      keyResults: portableKeyResults,
    };
    if (
      current.reflection !== portableReview.reflection ||
      current.challenges !== portableReview.challenges ||
      current.adjustments !== portableReview.adjustments ||
      Number(current.reviewedAt) !== portableReview.reviewedAt ||
      stableJson(normalizedContext) !== stableJson(comparablePortableContext)
    ) {
      conflict(`reviews[${index}]`);
    }
  }
}

function assertLifecycleCanConverge(
  existing: Pick<GoalPortabilitySnapshot, 'status' | 'archivedAt' | 'deletedAt'>,
  goal: GoalPortableDefinitionV3,
): void {
  if (existing.deletedAt !== null) {
    throw new Error(
      `goals@3 deterministic target lifecycle conflicts with portable goal ${goal.ref}: deleted target cannot be replayed`,
    );
  }
  const allowedPrefixes: Record<GoalStatus, readonly GoalStatus[]> = {
    [GoalStatus.Planned]: [GoalStatus.Planned],
    [GoalStatus.InProgress]: [GoalStatus.Planned, GoalStatus.InProgress],
    [GoalStatus.Completed]: [GoalStatus.Planned, GoalStatus.InProgress, GoalStatus.Completed],
    [GoalStatus.Abandoned]: [GoalStatus.Planned, GoalStatus.InProgress, GoalStatus.Abandoned],
  };
  if (!allowedPrefixes[goal.status].includes(existing.status)) {
    throw new Error(
      `goals@3 deterministic target lifecycle conflicts with portable goal ${goal.ref}: ${existing.status} cannot converge to ${goal.status}`,
    );
  }
  if (existing.archivedAt !== null && existing.status !== goal.status) {
    throw new Error(
      `goals@3 deterministic target lifecycle conflicts with portable goal ${goal.ref}: archived goal cannot change status`,
    );
  }
  if (!goal.archived && existing.archivedAt !== null) {
    throw new Error(
      `goals@3 deterministic target lifecycle conflicts with portable goal ${goal.ref}: archived target cannot converge to unarchived`,
    );
  }
}
