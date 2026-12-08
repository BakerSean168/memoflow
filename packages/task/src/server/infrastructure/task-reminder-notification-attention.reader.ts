/**
 * Task reminder notification attention reader.
 *
 * Task owns occurrence truth; Notification only consumes this projection. A
 * `task.reminder` Fact belongs to the Task occurrence referenced by its
 * `relatedEntity`. When that occurrence is gone (deleted or cascade-removed with
 * its plan), the Fact is orphaned and must be withdrawn before cleanup.
 */

import type {
  NotificationOwnerAttention,
  NotificationOwnerAttentionReader,
} from '@memoflow/notification-contracts';
import type { ITaskOccurrenceRepository } from '../domain/repositories/i-task-occurrence-repository';

const TASK_ENTITY_TYPE = 'Task';

export function createTaskNotificationAttentionReader(deps: {
  readonly taskOccurrenceRepository: Pick<ITaskOccurrenceRepository, 'findByIdForIdentity'>;
}): NotificationOwnerAttentionReader {
  return async ({ identityId, notifications }) => {
    const occurrenceIds = [
      ...new Set(
        notifications.flatMap((notification) =>
          notification.relatedEntityType === TASK_ENTITY_TYPE &&
          notification.relatedEntityId !== null &&
          notification.relatedEntityId !== undefined
            ? [notification.relatedEntityId]
            : [],
        ),
      ),
    ];
    const occurrences = new Map(
      await Promise.all(
        occurrenceIds.map(
          async (occurrenceId) =>
            [
              occurrenceId,
              await deps.taskOccurrenceRepository.findByIdForIdentity(identityId, occurrenceId),
            ] as const,
        ),
      ),
    );
    const result = new Map<string, NotificationOwnerAttention>();
    for (const notification of notifications) {
      const occurrenceId = notification.relatedEntityId;
      if (notification.relatedEntityType !== TASK_ENTITY_TYPE || !occurrenceId) continue;
      const occurrence = occurrences.get(occurrenceId);
      if (occurrence && occurrence.deletedAt === null) continue;
      result.set(String(notification.id), {
        groupKey: occurrenceId,
        sourceMissing: true,
        needsAction: false,
        nextAttentionAt: null,
      });
    }
    return result;
  };
}
