import type { IdentityId } from '@memoflow/shared-primitives';
import type { TaskOccurrenceId } from '../../value-objects/task-occurrence-id';
import type { TaskPlanId } from '../../value-objects/task-plan-id';
import type { TaskGoalBindingDTO } from '../../value-objects/task-goal-binding';
import type { TaskPlanOutcome as TaskPlanOutcomeValue } from '../../value-objects/task-plan-outcome';

/**
 * Authoritative Task Plan outcome transition fact (ADR-057 / SETTLE-3501).
 *
 * PlanCompletion settlement is driven exclusively by this fact. Occurrence
 * completion/skip/missed are inputs to the Task-owned evaluator; downstream
 * consumers never infer plan success from raw occurrence rows.
 */
export interface TaskPlanOutcomeChangedEvent {
  identityId: IdentityId;
  taskPlanId: TaskPlanId;
  triggeringTaskOccurrenceId: TaskOccurrenceId;
  taskTitle: string;
  goalBinding: TaskGoalBindingDTO | null;
  previousOutcome: TaskPlanOutcomeValue;
  nextOutcome: TaskPlanOutcomeValue;
  /**
   * Causal settlement version for the plan source (ADR-128): sum of all
   * occurrence versions + plan version at evaluation time. Monotonic across
   * outcome flips because every flip is caused by an occurrence version bump.
   */
  settlementVersion: number;
  changedAt: number;
}
