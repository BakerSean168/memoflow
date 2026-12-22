import { sha256Hex } from '@memoflow/shared-primitives';
import { portableDeepEqual } from '../portable-deep-equal';
import type { Prisma } from '@memoflow/database';
import {
  NotificationSyncEventSchema,
  type NotificationSyncEvent,
} from '@memoflow/notification-contracts';

/**
 * Owner-side append, usable inside a producer's transaction. Only the Owner
 * path supplies the identity; this is not a generic client upload delegate.
 */
export function createNotificationSyncEventStore(
  db: Pick<Prisma.TransactionClient, 'notificationSyncEvent'>,
) {
  return {
    async append(
      identityId: string,
      input: NotificationSyncEvent,
      legacyFactKey?: string,
    ): Promise<void> {
      const event = NotificationSyncEventSchema.parse(input);
      if (event.identityId !== identityId) {
        throw new Error('Notification sync event does not belong to the producer identity');
      }
      const identity = [identityId, event.requestId, event.kind];
      const id = await sha256Hex(JSON.stringify(identity));
      const data = {
        id,
        identityId,
        requestId: event.requestId,
        kind: event.kind,
        eventJson: JSON.stringify(event),
        createdAt: new Date(event.createdAt),
        legacyFactKey: legacyFactKey ?? null,
      };
      await db.notificationSyncEvent.createMany({ data: [data], skipDuplicates: true });
      const canonical = await db.notificationSyncEvent.findUniqueOrThrow({
        where: { id },
        select: { eventJson: true, legacyFactKey: true },
      });
      if (
        canonical.legacyFactKey !== data.legacyFactKey ||
        !portableDeepEqual(JSON.parse(canonical.eventJson), JSON.parse(data.eventJson))
      ) {
        throw new Error('Notification sync event conflicts with an immutable fact');
      }
    },
  };
}
