import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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
    async append(identityId: string, input: NotificationSyncEvent): Promise<void> {
      const event = NotificationSyncEventSchema.parse(input);
      if (event.identityId !== identityId) {
        throw new Error('Notification sync event does not belong to the producer identity');
      }
      const identity = [identityId, event.requestId, event.kind];
      const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
      const data = {
        id,
        identityId,
        requestId: event.requestId,
        kind: event.kind,
        eventJson: JSON.stringify(event),
        createdAt: new Date(event.createdAt),
      };
      await db.notificationSyncEvent.createMany({ data: [data], skipDuplicates: true });
      const canonical = await db.notificationSyncEvent.findUniqueOrThrow({
        where: { id },
        select: { eventJson: true },
      });
      if (!isDeepStrictEqual(JSON.parse(canonical.eventJson), JSON.parse(data.eventJson))) {
        throw new Error('Notification sync event conflicts with an immutable fact');
      }
    },
  };
}
