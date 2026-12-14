import type { IGoalRepository } from '../../../domain';
import type { GoalRelationCleanupPort } from '../../ports/goal-relation-cleanup.port';
import type { GoalTaskBindingCleanupPort } from '../../ports/goal-task-binding-cleanup.port';

export interface GoalDeletionTransactionContext {
  readonly goalRepository: IGoalRepository;
  readonly relationCleanup: GoalRelationCleanupPort;
  readonly taskBindingCleanup: GoalTaskBindingCleanupPort;
}

/** Same-database transaction seam for Goal deletion + Shared Relation cleanup. */
export interface GoalDeletionTransactionRunner {
  run<T>(work: (context: GoalDeletionTransactionContext) => Promise<T>): Promise<T>;
}
