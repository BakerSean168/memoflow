import { portableDeepEqual } from '../portable-deep-equal';
import type { Prisma, PrismaClient } from '@memoflow/database';
import {
  NotificationChannelType,
  NotificationRequestedSchema,
  NotificationSyncEventSchema,
  NOTIFICATION_REQUESTED_MESSAGE_TYPE,
  type NotificationRequested,
} from '@memoflow/notification-contracts';
import { createNotificationSyncEventStore } from './notification-sync-event.store';

type Tx = Prisma.TransactionClient;

export async function lockNotificationRouting(tx: Tx, identityId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM accounts WHERE id = ${identityId} AND status = 'Active' FOR NO KEY UPDATE
  `;
  if (rows.length !== 1) throw new Error('Notification cutover requires an active account');
}

/** Request identity is the stable outbox operation; old Facts use the envelope key. */
export async function retainDesktopRequest(
  tx: Tx,
  operationId: string,
  envelope: NotificationRequested,
  createdAt: Date,
): Promise<void> {
  if (envelope.expiresAt !== undefined && envelope.expiresAt <= createdAt.getTime()) return;
  // The outbox may already have been pruned when a business retry uses a
  // fresh operation ID. Resolve to the first immutable event by Fact key.
  const first = await tx.notificationSyncEvent.findFirst({
    where: {
      identityId: envelope.identityId,
      legacyFactKey: envelope.idempotencyKey,
      kind: 'requested',
    },
    select: { eventJson: true },
  });
  if (first) {
    const stored = NotificationSyncEventSchema.parse(JSON.parse(first.eventJson));
    if (stored.kind !== 'requested' || !portableDeepEqual(stored.envelope, envelope)) {
      throw new Error('Notification request conflicts with an immutable Fact key');
    }
    return;
  }

  await createNotificationSyncEventStore(tx).append(
    envelope.identityId,
    {
      protocolVersion: 1,
      kind: 'requested',
      requestId: operationId,
      identityId: envelope.identityId,
      createdAt: createdAt.toISOString(),
      audience: 'both',
      businessKey: envelope.occurrenceKey,
      sourceRevision: envelope.idempotencyKey,
      envelope,
    },
    envelope.idempotencyKey,
  );
}

async function retireLegacyDesktopDispatch(tx: Tx, identityId: string): Promise<void> {
  await tx.notificationDispatchOutbox.updateMany({
    where: {
      identityId,
      channel: NotificationChannelType.Desktop,
      status: { in: ['pending', 'running', 'retryable'] },
    },
    data: {
      status: 'cancelled',
      ownerToken: null,
      claimId: null,
      fencingToken: { increment: 1 },
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      heartbeatIntervalMs: null,
      nextRetryAt: null,
      finishedAt: new Date(),
    },
  });
}

/**
 * Explicit isolated-host port, not exposed by HTTP or CRUD. The host must prove
 * old workers are stopped before it is constructed/called. A stale offline
 * legacy binary cannot be fenced by an account row it never reads.
 */
export function createIsolatedNotificationDesktopCutover(
  db: PrismaClient,
  verifyIsolatedQuiescence: (
    identityId: string,
    transition: 'activate' | 'rollback',
  ) => Promise<boolean>,
) {
  return {
    async activate(identityId: string): Promise<number> {
      if (!(await verifyIsolatedQuiescence(identityId, 'activate'))) {
        throw new Error('Old desktop notification workers have not stopped');
      }
      return db.$transaction(async (tx) => {
        await lockNotificationRouting(tx, identityId);
        const previous = await tx.notificationDesktopCutover.findUnique({
          where: { id: identityId },
        });
        if (previous?.mode === 'desktop-local') return previous.watermark;
        if (previous) throw new Error('A rolled-back boundary cannot be reused');
        const existing = await tx.notificationSyncEvent.aggregate({
          where: { identityId },
          _max: { streamPosition: true },
        });
        const watermark = existing._max.streamPosition ?? 0;
        // Only in-flight requests without a Fact enter the new lane. Facts,
        // even a Fact whose outbox is still running, count as legacy history.
        const candidates = await tx.outboxMessage.findMany({
          where: {
            identityId,
            messageType: NOTIFICATION_REQUESTED_MESSAGE_TYPE,
            status: { in: ['pending', 'running', 'retryable'] },
          },
          orderBy: { id: 'asc' },
        });
        // Read the work set before stamping the snapshot: a Web worker may
        // finish between the two statements, but cannot make an in-flight
        // request disappear from the already selected set.
        await tx.$executeRaw`
          UPDATE notifications SET desktop_historic = true WHERE identity_id = ${identityId}
        `;
        for (const row of candidates) {
          const envelope = NotificationRequestedSchema.parse(JSON.parse(row.payloadJson));
          if (
            envelope.identityId !== identityId ||
            envelope.idempotencyKey !== row.idempotencyKey
          ) {
            throw new Error('Outbox row ownership does not match its notification request');
          }
          const fact = await tx.notification.findUnique({
            where: {
              identityId_idempotencyKey: { identityId, idempotencyKey: envelope.idempotencyKey },
            },
            select: { desktopHistoric: true },
          });
          if (!fact?.desktopHistoric)
            await retainDesktopRequest(tx, row.id, envelope, row.createdAt);
        }
        await retireLegacyDesktopDispatch(tx, identityId);
        await tx.notificationDesktopCutover.create({
          data: { id: identityId, protocolVersion: 1, watermark, mode: 'desktop-local' },
        });
        return watermark;
      });
    },
    async rollback(identityId: string): Promise<void> {
      if (!(await verifyIsolatedQuiescence(identityId, 'rollback'))) {
        throw new Error('Local desktop notification workers have not stopped');
      }
      await db.$transaction(async (tx) => {
        await lockNotificationRouting(tx, identityId);
        const control = await tx.notificationDesktopCutover.findUnique({
          where: { id: identityId },
        });
        if (control?.goalRemindersLocal)
          throw new Error('Roll back Goal desktop reminders before reverting Notification routing');
        if (control?.taskRemindersLocal)
          throw new Error('Stop local Task reminders before Notification rollback');
        const retired = await tx.notificationDesktopCutover.updateMany({
          where: { id: identityId, protocolVersion: 1, mode: 'desktop-local' },
          data: { mode: 'legacy' },
        });
        // Do not reopen rows previously created by a legacy writer during
        // the cutover interval. Only work created after rollback may deliver.
        if (retired.count === 1) await retireLegacyDesktopDispatch(tx, identityId);
      });
    },
  };
}
