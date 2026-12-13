import type { IdentityId } from '@memoflow/shared-primitives';
import type { TaskOccurrenceId } from '../../value-objects/task-occurrence-id';
import type { TaskPlanId } from '../../value-objects/task-plan-id';
import type { GoalId, KeyResultId } from '@memoflow/goal-contracts';

/** Explicit settlement source owned by the durable Task -> Goal contract. */
export const TaskGoalSettlementSourceType = {
  TaskOccurrence: 'TaskOccurrence',
  TaskPlan: 'TaskPlan',
} as const;
export type TaskGoalSettlementSourceTypeValue =
  (typeof TaskGoalSettlementSourceType)[keyof typeof TaskGoalSettlementSourceType];

export interface TaskGoalSettlementSource {
  type: TaskGoalSettlementSourceTypeValue;
  id: string;
  /**
   * Causal version of the settlement source (ADR-128): occurrence version for
   * TaskOccurrence sources; sum of occurrence versions + plan version for
   * TaskPlan sources. A retraction wins over applies with a lower version.
   */
  sourceVersion: number;
}

/** Recording intent is Task-owned; Goal maps it to its authorship. */
export const TaskGoalRecordingMode = {
  FixedAutomatic: 'FixedAutomatic',
  PromptedUserMeasurement: 'PromptedUserMeasurement',
} as const;
export type TaskGoalRecordingMode =
  (typeof TaskGoalRecordingMode)[keyof typeof TaskGoalRecordingMode];

interface TaskGoalProgressOutboxEventV2Base {
  eventId: string;
  schemaVersion: 2;
  eventType: 'task.goal-progress-requested';
  identityId: IdentityId;
  taskOccurrenceId: TaskOccurrenceId;
  taskPlanId: TaskPlanId;
  occurredAt: number;
}

/** Apply one configured Task contribution to a Goal KR. */
export interface TaskGoalProgressApplyEventV2 extends TaskGoalProgressOutboxEventV2Base {
  action: 'apply';
  recordingMode: TaskGoalRecordingMode;
  note?: string | null;
  goalId: GoalId;
  keyResultId: KeyResultId;
  value: number;
  source: TaskGoalSettlementSource;
  taskTitle: string;
}

/**
 * Revert Task-owned contribution sources after an execution correction.
 * A correction intentionally names both possible source identities so Goal never
 * has to infer settlement source from a trigger or re-read Task state.
 */
export interface TaskGoalProgressRevertEventV2 extends TaskGoalProgressOutboxEventV2Base {
  action: 'revert';
  sources: TaskGoalSettlementSource[];
}

export type TaskGoalProgressOutboxEventV2 =
  | TaskGoalProgressApplyEventV2
  | TaskGoalProgressRevertEventV2;
