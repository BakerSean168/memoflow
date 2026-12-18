import { GoalStatus } from '@memoflow/goal-contracts';
import type { GoalEventMap } from '@memoflow/goal-contracts';
import { GoalInvalidLifecycleTransitionError } from '../value-objects';
import type { GoalController } from './goal-state';
import { ensureNotDeleted, ensureModifiable, emitGoalArchived } from './goal-helpers';

export function transitionTo(goal: GoalController, newStatus: GoalStatus): boolean {
  ensureModifiable(goal);
  if (newStatus === goal._props.status) return false;
  const previousStatus = goal._props.status;
  const allowed: Record<GoalStatus, readonly GoalStatus[]> = {
    [GoalStatus.Planned]: [GoalStatus.InProgress, GoalStatus.Abandoned],
    [GoalStatus.InProgress]: [GoalStatus.Planned, GoalStatus.Completed, GoalStatus.Abandoned],
    [GoalStatus.Completed]: [GoalStatus.InProgress],
    [GoalStatus.Abandoned]: [GoalStatus.Planned, GoalStatus.InProgress],
  };
  if (!allowed[previousStatus].includes(newStatus)) {
    throw new GoalInvalidLifecycleTransitionError(previousStatus, newStatus);
  }

  const now = Date.now();
  goal._props.status = newStatus;
  if (newStatus === GoalStatus.Completed) goal._props.completedAt = now;
  else if (previousStatus === GoalStatus.Completed) goal._props.completedAt = null;
  goal._props.updatedAt = now;
  goal.addDomainEvent<GoalEventMap['goal:status-changed']>('goal:status-changed', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    previousStatus,
    newStatus,
  });
  return true;
}

export function plan(goal: GoalController): void {
  transitionTo(goal, GoalStatus.Planned);
}

export function activate(goal: GoalController): void {
  transitionTo(goal, GoalStatus.InProgress);
}

export function abandon(goal: GoalController): void {
  transitionTo(goal, GoalStatus.Abandoned);
}

export function markAsCompleted(goal: GoalController): void {
  if (!transitionTo(goal, GoalStatus.Completed)) return;
  goal.addDomainEvent<GoalEventMap['goal:completed']>('goal:completed', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    finalProgress: goal.calculateProgress(),
    completedAt: goal._props.completedAt!,
  });
}

export function archive(goal: GoalController): void {
  if (goal._props.archivedAt) return;
  ensureNotDeleted(goal);
  const now = Date.now();
  goal._props.archivedAt = now;
  goal._props.updatedAt = now;
  emitGoalArchived(goal, now);
}

export function softDelete(goal: GoalController): void {
  if (goal._props.deletedAt) return;
  const now = Date.now();
  goal._props.deletedAt = now;
  goal._props.updatedAt = now;
  goal.addDomainEvent<GoalEventMap['goal:deleted']>('goal:deleted', {
    identityId: goal._props.identityId,
    goalId: goal.id,
    goal: goal.toServerDTO(true),
    isSoftDelete: true,
    deletedAt: now,
  });
}

/**
 * ✅ 检查是否可以永久删除
 *
 * 只有已归档的目标才能被永久删除。
 */
export function canBePermanentlyDeleted(goal: GoalController): boolean {
  return goal._props.archivedAt !== null;
}
