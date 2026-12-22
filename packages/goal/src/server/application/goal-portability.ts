import type {
  GoalMutationReceipt,
  GoalPortableDefinitionV3,
  GoalPortablePayloadV3,
} from '@memoflow/goal-contracts';
import { GoalPortablePayloadV3Schema, GoalStatus } from '@memoflow/goal-contracts';
import { LabelPortablePayloadV3Schema } from '@memoflow/label-contracts';
import type {
  PortableCapability,
  PortableCapabilityExecutionContext,
  PortableCapabilityReceipt,
  PortableReferenceV3,
} from '@memoflow/data-portability-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { GoalApplicationPort } from './goal.application.port';
import type {
  GoalPortabilityApplicationPort,
  GoalPortabilityRestoreInput,
} from './goal-portability.application.port';

import {
  deterministicGoalId,
  deterministicKeyResultId,
  deterministicRecordId,
  deterministicReviewId,
} from './goal-portability-ids';
import { assertExistingGoalMatchesPortableDefinition } from './goal-portability-replay';

async function bindGoalReferences(
  context: PortableCapabilityExecutionContext,
  goal: GoalPortableDefinitionV3,
  id: string,
): Promise<void> {
  context.references.bindImportedReference(goal.ref, id);
  for (const keyResult of goal.keyResults) {
    context.references.bindImportedReference(
      keyResult.ref,
      await deterministicKeyResultId(context.identityId, keyResult.ref),
    );
  }
  for (const record of goal.records) {
    context.references.bindImportedReference(
      record.ref,
      await deterministicRecordId(context.identityId, record.ref),
    );
  }
  for (const review of goal.reviews) {
    context.references.bindImportedReference(
      review.ref,
      await deterministicReviewId(context.identityId, review.ref),
    );
  }
}

function systemContext(
  context: PortableCapabilityExecutionContext,
  goalRef: PortableReferenceV3,
): ExecutionContext {
  return {
    identityId: context.identityId,
    requestId: `portable:${context.batchId}:${goalRef}`,
    traceId: `portable:${context.batchId}:${goalRef}`,
    startedAt: Date.now(),
    source: 'system',
  };
}

function requireResult<T>(result: Result<T>, operation: string): T {
  if (result.ok) return result.data;
  throw new Error(`${operation}: ${result.error.code}: ${result.error.message}`);
}

function assertLabelRefsArePresent(
  payload: GoalPortablePayloadV3,
  context: PortableCapabilityExecutionContext,
): void {
  const labelsPayload = LabelPortablePayloadV3Schema.safeParse(
    context.importedCapabilityPayloads?.get('labels'),
  );
  if (!labelsPayload.success) {
    throw new Error('goals@3 requires a valid labels@3 payload for label references');
  }
  const labelRefs = new Set(labelsPayload.data.labels.map((label) => label.ref));
  for (const goal of payload.goals) {
    for (const labelRef of goal.labelRefs) {
      if (!labelRefs.has(labelRef)) {
        throw new Error(`goals@3 label reference is missing from labels@3 payload: ${labelRef}`);
      }
    }
  }
}

function resolveDryRunLabelIds(
  goal: GoalPortableDefinitionV3,
  context: PortableCapabilityExecutionContext,
): string[] {
  return goal.labelRefs.map((ref) => context.references.resolveImportedReference(ref));
}

interface GoalLifecycleState {
  goalId: string;
  goalVersion: number;
  status: GoalStatus;
  archivedAt: number | null;
}

async function transitionGoal(
  api: GoalPortableLifecyclePort,
  goal: GoalPortableDefinitionV3,
  context: PortableCapabilityExecutionContext,
  state: GoalLifecycleState,
): Promise<void> {
  const identityId = context.identityId;
  const step = async (
    operation: (
      id: string,
      identity: string,
      version: number,
    ) => Promise<Result<GoalMutationReceipt>>,
    name: string,
  ) => {
    const receipt = requireResult(
      await operation(state.goalId, identityId, state.goalVersion),
      name,
    );
    state.goalVersion = receipt.goalVersion;
    state.status = receipt.readModel.status;
    state.archivedAt = receipt.readModel.archivedAt;
  };

  if (goal.status === GoalStatus.InProgress && state.status === GoalStatus.Planned) {
    await step(api.activateGoal, 'activate portable goal');
  } else if (goal.status === GoalStatus.Completed) {
    if (state.status === GoalStatus.Planned) {
      await step(api.activateGoal, 'activate portable goal before completion');
    }
    if (state.status !== GoalStatus.Completed) {
      await step(api.completeGoal, 'complete portable goal');
    }
  } else if (goal.status === GoalStatus.Abandoned && state.status !== GoalStatus.Abandoned) {
    await step(api.abandonGoal, 'abandon portable goal');
  }

  if (goal.archived && state.archivedAt === null) {
    await step(api.archiveGoal, 'archive portable goal');
  }
}

export class GoalPortableCapability implements PortableCapability<GoalPortablePayloadV3> {
  readonly key = 'goals' as const;
  readonly schemaVersion = 3;
  readonly dependsOn = ['labels'] as const;
  readonly payloadSchema = GoalPortablePayloadV3Schema;

  async validateImport(
    payload: GoalPortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<void> {
    assertLabelRefsArePresent(payload, context);
  }

  constructor(
    private readonly api: GoalPortableLifecyclePort,
    private readonly portability: GoalPortabilityApplicationPort,
  ) {}

  async export(context: PortableCapabilityExecutionContext): Promise<GoalPortablePayloadV3> {
    const goals: GoalPortablePayloadV3['goals'] = [];
    const snapshots = await this.portability.listGoalSnapshots(context.identityId);
    for (const goal of snapshots) {
      const goalRef = context.references.declareExportReference(this.key, goal.id);
      goals.push({
        ref: goalRef,
        name: goal.name,
        summary: goal.summary,
        description: goal.description,
        status: goal.status,
        start: goal.start,
        target: goal.target,
        reminderConfig: goal.reminderConfig,
        archived: goal.archivedAt !== null,
        labelRefs: goal.labels.map((label) =>
          context.references.resolveExportReference('labels', label.id),
        ),
        keyResults: goal.keyResults.map((keyResult) => ({
          ref: context.references.declareExportReference('goals', keyResult.id),
          title: keyResult.title,
          description: keyResult.description,
          calculationMethod: keyResult.progress.aggregationMethod,
          initialValue: keyResult.progress.initialValue,
          currentValue: keyResult.progress.currentValue,
          trackingBaseValue: keyResult.progress.trackingBaseValue,
          targetValue: keyResult.progress.targetValue,
          target: keyResult.target,
          unit: keyResult.progress.unit,
          weight: keyResult.weight,
        })),
        records: goal.records
          .slice()
          .sort(
            (a, b) =>
              Number(a.recordedAt) - Number(b.recordedAt) ||
              String(a.id).localeCompare(String(b.id)),
          )
          .map((record) => ({
            ref: context.references.declareExportReference('goals', String(record.id)),
            keyResultRef: context.references.resolveExportReference(
              'goals',
              String(record.keyResultId),
            ),
            value: record.value,
            note: record.note,
            recordedAt: Number(record.recordedAt),
          })),
        reviews: goal.reviews
          .slice()
          .sort(
            (a, b) =>
              Number(a.reviewedAt) - Number(b.reviewedAt) ||
              String(a.id).localeCompare(String(b.id)),
          )
          .map((review) => ({
            ref: context.references.declareExportReference('goals', String(review.id)),
            reflection: review.reflection,
            challenges: review.challenges,
            adjustments: review.adjustments,
            reviewedAt: Number(review.reviewedAt),
            systemContext: {
              ...review.systemContext,
              signals: review.systemContext.signals.map((signal) =>
                signal.kind === 'key-result-movement'
                  ? {
                      ...signal,
                      evidence: signal.evidence.map(({ keyResultId, ...item }) => ({
                        ...item,
                        keyResultRef: context.references.resolveExportReference(
                          'goals',
                          String(keyResultId),
                        ),
                      })),
                    }
                  : signal,
              ),
              keyResults: review.systemContext.keyResults.map(({ keyResultId, ...keyResult }) => ({
                ...keyResult,
                keyResultRef: context.references.resolveExportReference(
                  'goals',
                  String(keyResultId),
                ),
              })),
            },
          })),
      });
    }
    return { goals };
  }

  async dryRun(
    payload: GoalPortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<PortableCapabilityReceipt> {
    const target = GoalPortablePayloadV3Schema.parse(payload);
    let created = 0;
    let skipped = 0;
    for (const goal of target.goals) {
      const id = await deterministicGoalId(context.identityId, goal.ref);
      const current = await this.portability.getGoalSnapshot(id, context.identityId);
      const labelIds = resolveDryRunLabelIds(goal, context);
      if (current) {
        await assertExistingGoalMatchesPortableDefinition(current, goal, labelIds);
        skipped += 1;
      } else {
        created += 1;
      }

      // Dry-run predicts the same deterministic ids apply persists, so dependents
      // ordered after goals can compare Goal/Key Result relations before any
      // mutation-capable call. These bindings are predictions on the operation-local
      // registry only; dry-run never mutates persistence. An already bound ref is
      // re-bound to the same deterministic prediction, so replay stays idempotent.
      await bindGoalReferences(context, goal, id);
    }
    return {
      created,
      updated: 0,
      skipped,
      warnings: [
        'goals@3 restores source-neutral Goal records; task-source provenance is not portable.',
      ],
    };
  }

  async apply(
    payload: GoalPortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<PortableCapabilityReceipt> {
    const target = GoalPortablePayloadV3Schema.parse(payload);
    let created = 0;
    let skipped = 0;

    const keyResultIdCache = new Map<string, string>();
    const keyResultId = async (ref: PortableReferenceV3): Promise<string> => {
      const cached = keyResultIdCache.get(ref);
      if (cached !== undefined) return cached;
      const resolved = await deterministicKeyResultId(context.identityId, ref);
      keyResultIdCache.set(ref, resolved);
      return resolved;
    };

    for (const goal of target.goals) {
      const id = await deterministicGoalId(context.identityId, goal.ref);
      const labelIds = goal.labelRefs.map((ref) =>
        context.references.resolveImportedReference(ref),
      );
      const existing = await this.portability.getGoalSnapshot(id, context.identityId);
      if (!existing) created += 1;

      const input: GoalPortabilityRestoreInput = {
        id: id as never,
        name: goal.name,
        summary: goal.summary ?? undefined,
        description: goal.description ?? undefined,
        start: goal.start ?? undefined,
        target: goal.target ?? undefined,
        reminderConfig: goal.reminderConfig,
        labelIds,
        initialKeyResults: await Promise.all(
          goal.keyResults.map(async (keyResult) => ({
            id: (await keyResultId(keyResult.ref)) as never,
            title: keyResult.title,
            description: keyResult.description,
            calculationMethod: keyResult.calculationMethod,
            initialValue: keyResult.initialValue,
            currentValue: keyResult.currentValue,
            trackingBaseValue: keyResult.trackingBaseValue,
            targetValue: keyResult.targetValue,
            target: keyResult.target,
            unit: keyResult.unit,
            weight: keyResult.weight,
          })),
        ),
        records: await Promise.all(
          goal.records.map(async (record) => ({
            id: (await deterministicRecordId(context.identityId, record.ref)) as never,
            keyResultId: (await keyResultId(record.keyResultRef)) as never,
            value: record.value,
            note: record.note,
            sourceType: null,
            sourceId: null,
            recordedAt: record.recordedAt,
            createdAt: record.recordedAt,
            updatedAt: record.recordedAt,
          })),
        ),
        reviews: await Promise.all(
          goal.reviews.map(async (review) => ({
            id: (await deterministicReviewId(context.identityId, review.ref)) as never,
            reflection: review.reflection,
            challenges: review.challenges,
            adjustments: review.adjustments,
            reviewedAt: review.reviewedAt,
            createdAt: review.reviewedAt,
            updatedAt: review.reviewedAt,
            systemContext: {
              ...review.systemContext,
              signals: await Promise.all(
                review.systemContext.signals.map(async (signal) =>
                  signal.kind === 'key-result-movement'
                    ? {
                        ...signal,
                        evidence: await Promise.all(
                          signal.evidence.map(async ({ keyResultRef, ...item }) => ({
                            ...item,
                            keyResultId: await keyResultId(keyResultRef),
                          })),
                        ),
                      }
                    : signal,
                ),
              ),
              keyResults: await Promise.all(
                review.systemContext.keyResults.map(async (keyResult) => ({
                  ...keyResult,
                  keyResultId: (await keyResultId(keyResult.keyResultRef)) as never,
                })),
              ),
            } as never,
          })),
        ),
      };
      let lifecycleState: GoalLifecycleState;
      if (existing) {
        await assertExistingGoalMatchesPortableDefinition(existing, goal, labelIds);
        skipped += 1;
        lifecycleState = {
          goalId: existing.id,
          goalVersion: existing.version,
          status: existing.status,
          archivedAt: existing.archivedAt,
        };
      } else {
        const receipt = requireResult(
          await this.portability.restoreGoalForPortability(input, systemContext(context, goal.ref)),
          'create portable goal',
        );

        const committed = await this.portability.getGoalSnapshot(id, context.identityId);
        if (!committed) {
          throw new Error(`goals@3 portable goal was not persisted: ${goal.ref}`);
        }
        await assertExistingGoalMatchesPortableDefinition(committed, goal, labelIds);
        lifecycleState = {
          goalId: receipt.goalId,
          goalVersion: receipt.goalVersion,
          status: receipt.readModel.status,
          archivedAt: receipt.readModel.archivedAt,
        };
      }

      await bindGoalReferences(context, goal, lifecycleState.goalId);
      await transitionGoal(this.api, goal, context, lifecycleState);
    }

    return {
      created,
      updated: 0,
      skipped,
      warnings: [
        'goals@3 restores source-neutral Goal records; task-source provenance is not portable.',
      ],
    };
  }
}

export function createGoalPortableCapability(
  api: GoalPortableLifecyclePort,
  portability: GoalPortabilityApplicationPort,
): GoalPortableCapability {
  return new GoalPortableCapability(api, portability);
}

type GoalPortableLifecyclePort = Pick<
  GoalApplicationPort,
  'activateGoal' | 'completeGoal' | 'abandonGoal' | 'archiveGoal'
>;
