import { z } from 'zod';
import { NotificationRequestedSchema } from './notification-requested';

/** Delivery policy and worker receipts are not part of this sync protocol. */
export const NOTIFICATION_SYNC_EVENTS_TABLE = 'notification_sync_events' as const;

const base = {
  protocolVersion: z.literal(1),
  requestId: z.string().min(1).max(512),
  identityId: z.string().min(1),
  createdAt: z.iso.datetime(),
};

export const NotificationSyncEventSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...base,
      kind: z.literal('requested'),
      businessKey: z.string().min(1),
      sourceRevision: z.string().min(1),
      audience: z.enum(['web', 'desktop', 'both']),
      envelope: NotificationRequestedSchema,
    }),
    z.strictObject({
      ...base,
      kind: z.literal('cancelled'),
    }),
  ])
  .superRefine((event, ctx) => {
    if (event.kind !== 'requested') return;
    if (event.envelope.identityId !== event.identityId) {
      ctx.addIssue({
        code: 'custom',
        path: ['envelope', 'identityId'],
        message: 'Sync request and envelope must belong to the same identity',
      });
    }
    if (
      event.envelope.expiresAt !== undefined &&
      event.envelope.expiresAt <= Date.parse(event.createdAt)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['envelope', 'expiresAt'],
        message: 'Notification expiry must follow request creation',
      });
    }
  });

export type NotificationSyncEvent = z.infer<typeof NotificationSyncEventSchema>;
