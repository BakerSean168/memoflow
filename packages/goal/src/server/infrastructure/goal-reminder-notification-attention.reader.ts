/**
 * Goal reminder notification attention reader.
 *
 * Goal owns goal truth; Notification only consumes this projection. A
 * `goal.reminder` Fact belongs to the Goal referenced by its `relatedEntity`.
 * Soft deletion hides the goal and permanent deletion removes it, so either
 * state means the reminder is orphaned and must be withdrawn before cleanup.
 */

import type {
  NotificationOwnerAttention,
  NotificationOwnerAttentionReader,
} from '@memoflow/notification-contracts';
import type { IGoalRepository } from '../domain/repositories/i-goal-repository';

const GOAL_ENTITY_TYPE = 'Goal';

export function createGoalNotificationAttentionReader(deps: {
  readonly goalRepository: Pick<IGoalRepository, 'findByIdForIdentity'>;
}): NotificationOwnerAttentionReader {
  return async ({ identityId, notifications }) => {
    const goalIds = [
      ...new Set(
        notifications.flatMap((notification) =>
          notification.relatedEntityType === GOAL_ENTITY_TYPE &&
          notification.relatedEntityId !== null &&
          notification.relatedEntityId !== undefined
            ? [notification.relatedEntityId]
            : [],
        ),
      ),
    ];
    const goals = new Map(
      await Promise.all(
        goalIds.map(
          async (goalId) =>
            [goalId, await deps.goalRepository.findByIdForIdentity(identityId, goalId)] as const,
        ),
      ),
    );
    const result = new Map<string, NotificationOwnerAttention>();
    for (const notification of notifications) {
      const goalId = notification.relatedEntityId;
      if (notification.relatedEntityType !== GOAL_ENTITY_TYPE || !goalId) continue;
      const goal = goals.get(goalId);
      if (goal && goal.deletedAt === null) continue;
      result.set(String(notification.id), {
        groupKey: goalId,
        sourceMissing: true,
        needsAction: false,
        nextAttentionAt: null,
      });
    }
    return result;
  };
}
