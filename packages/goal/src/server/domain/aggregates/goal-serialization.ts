import type { GoalServerDTO } from '@memoflow/goal-contracts';
import type { GoalController } from './goal-state';

export function toServerDTO(goal: GoalController, includeChildren: boolean = false): GoalServerDTO {
  return {
    id: goal.id,
    identityId: goal._props.identityId,
    name: goal._props.name,
    summary: goal._props.summary,
    description: goal._props.description,
    status: goal._props.status,
    start: goal._props.start,
    target: goal._props.target,
    completedAt: goal._props.completedAt,
    archivedAt: goal._props.archivedAt,
    sortOrder: goal._props.sortOrder,
    reminderConfig: goal._props.reminderConfig?.toDTO() ?? null,
    createdAt: goal._props.createdAt,
    updatedAt: goal._props.updatedAt,
    deletedAt: goal._props.deletedAt,
    keyResults: includeChildren ? goal._props.keyResults.map((kr) => kr.toServerDTO()) : null,
    weightSnapshots: includeChildren ? goal._props.weightSnapshots.map((ws) => ws.toDTO()) : null,
    goalReviews: includeChildren ? goal._props.goalReviews.map((r) => r.toServerDTO()) : null,
    version: goal._props.version,
  };
}

export function toClientDTO(
  goal: GoalController,
  includeChildren: boolean = false,
): import('@memoflow/goal-contracts').GoalClientDTO {
  const totalKeyResults = goal._props.keyResults.length;
  const completedKeyResults = goal._props.keyResults.filter((kr) => kr.isCompleted()).length;

  return {
    id: goal.id,
    identityId: goal._props.identityId,
    name: goal._props.name,
    summary: goal._props.summary,
    description: goal._props.description,
    status: goal._props.status,
    start: goal._props.start ?? null,
    target: goal._props.target ?? null,
    completedAt: goal._props.completedAt ?? null,
    archivedAt: goal._props.archivedAt ?? null,
    sortOrder: goal._props.sortOrder,
    reminderConfig: goal._props.reminderConfig?.toDTO() ?? null,
    labels: goal._labelProjection.map((label) => ({ ...label })),
    version: goal._props.version,
    createdAt: goal._props.createdAt,
    updatedAt: goal._props.updatedAt,
    deletedAt: goal._props.deletedAt ?? null,
    keyResults: includeChildren ? goal._props.keyResults.map((kr) => kr.toClientDTO()) : null,
    reviews: includeChildren ? goal._props.goalReviews.map((r) => r.toClientDTO()) : null,
    totalKeyResults,
    completedKeyResults,
    overallProgress: goal.calculateProgress(),
  };
}
