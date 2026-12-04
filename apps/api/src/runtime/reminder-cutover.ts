import type { Prisma, PrismaClient } from '@memoflow/database';
import {
  NOTIFICATION_REQUESTED_MESSAGE_TYPE,
  NotificationRequestedSchema,
  type NotificationRequested,
} from '@memoflow/notification';
import type { SchedulingPort } from '@memoflow/schedule-contracts';

export interface ReminderCutoverLane {
  readonly name: 'Task' | 'Goal';
  readonly ownerType: string;
  readonly handlerKey: string;
  readonly source: string;
  readonly workflowKey: string;
  readonly receiptPrefix: string;
  readonly localColumn: 'taskRemindersLocal' | 'goalRemindersLocal';
  readonly cutoverColumn: 'taskReminderCutoverAt' | 'goalReminderCutoverAt';
  readonly rollbackColumn: 'taskReminderRollbackAt' | 'goalReminderRollbackAt';
  readonly resumeColumn: 'taskReminderResumeWatermark' | 'goalReminderResumeWatermark';
}

export function belongsToReminderLane(lane: ReminderCutoverLane, envelope: NotificationRequested) {
  return envelope.source === lane.source && envelope.workflowKey === lane.workflowKey;
}

export function isLegacyReminderRequest(
  lane: ReminderCutoverLane,
  envelope: NotificationRequested,
) {
  return (
    belongsToReminderLane(lane, envelope) && !envelope.occurrenceKey.startsWith(lane.receiptPrefix)
  );
}

export async function lockReminderRouting(tx: Prisma.TransactionClient, id: string) {
  // The same account lock as the Notification cutover orders legacy generation
  // with publication/retirement. NO KEY UPDATE does not block child FK checks.
  const account = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM accounts WHERE id = ${id} AND status = 'Active' FOR NO KEY UPDATE
  `;
  return account.length === 1;
}

export function createReminderCloudFence(db: PrismaClient, lane: ReminderCutoverLane) {
  async function allowsCloud(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.notificationDesktopCutover.findUnique({ where: { id } });
    return !row || (row.protocolVersion === 1 && !row[lane.localColumn]);
  }

  return {
    allowsCloud: (identityId: string) => allowsCloud(db, identityId),
    async filterCloudRefs<T extends { identityId: string }>(refs: readonly T[]): Promise<T[]> {
      const ids = [...new Set(refs.map((ref) => ref.identityId))];
      if (!ids.length) return [];
      const rows = await db.notificationDesktopCutover.findMany({
        where: {
          id: { in: ids },
          OR: [{ [lane.localColumn]: true }, { protocolVersion: { not: 1 } }],
        },
        select: { id: true },
      });
      const retired = new Set(rows.map((row) => row.id));
      return refs.filter((ref) => !retired.has(ref.identityId));
    },
    scopeCloudReconcile(port: SchedulingPort): SchedulingPort {
      return {
        removeOwner: (owner) => port.removeOwner(owner),
        reconcile: (owner, desired) =>
          db.$transaction(async (tx) => {
            if (
              !(await lockReminderRouting(tx, owner.identityId)) ||
              !(await allowsCloud(tx, owner.identityId))
            ) {
              return port.removeOwner(owner);
            }
            return port.reconcile(owner, desired);
          }),
      };
    },
    runCloudReminder<T>(
      identityId: string,
      run: (options: { txClient: unknown }) => Promise<T>,
    ): Promise<T | null> {
      return db.$transaction(async (tx) =>
        (await lockReminderRouting(tx, identityId)) && (await allowsCloud(tx, identityId))
          ? run({ txClient: tx })
          : null,
      );
    },

    async runRequestedMaterialization(
      envelope: NotificationRequested,
      materialize: () => Promise<void>,
      isEligible: (
        tx: Prisma.TransactionClient,
        envelope: NotificationRequested,
      ) => Promise<boolean>,
    ): Promise<void> {
      if (!belongsToReminderLane(lane, envelope)) return materialize();
      await db.$transaction(async (tx) => {
        if (!(await lockReminderRouting(tx, envelope.identityId))) return;
        const allowed = isLegacyReminderRequest(lane, envelope)
          ? await allowsCloud(tx, envelope.identityId)
          : await isEligible(tx, envelope);
        if (allowed) await materialize();
      });
    },
  };
}

/** Cutover is currently available only to an explicitly isolated host. */
export function createIsolatedReminderCutover(
  db: PrismaClient,
  lane: ReminderCutoverLane,
  ready: (identityId: string, phase: 'activate' | 'rollback') => Promise<boolean>,
  clock = () => new Date(),
) {
  return {
    async activate(id: string): Promise<Date> {
      if (!(await ready(id, 'activate')))
        throw new Error(`${lane.name} desktop cutover prerequisites not proved`);
      return db.$transaction(async (tx) => {
        if (!(await lockReminderRouting(tx, id)))
          throw new Error(`${lane.name} account is inactive`);
        const control = await tx.notificationDesktopCutover.findUnique({ where: { id } });
        if (control?.mode !== 'desktop-local' || control.protocolVersion !== 1)
          throw new Error('Desktop Notification cutover must be active first');
        const previous = control[lane.cutoverColumn];
        if (previous) {
          if (control[lane.localColumn]) return previous;
          throw new Error(`A rolled-back ${lane.name} boundary cannot be reused`);
        }
        const at = clock();
        await tx.scheduledInvocation.updateMany({
          where: {
            identityId: id,
            ownerType: lane.ownerType,
            handlerKey: lane.handlerKey,
            status: { in: ['pending', 'running', 'retry_wait'] },
          },
          data: {
            status: 'superseded',
            nextAttemptAt: null,
            claimToken: null,
            claimExpiresAt: null,
            fencingToken: { increment: 1 },
          },
        });
        // Stale claimed messages lose their leases; the materialization gate also
        // checks these requests under the same lock before creating their Facts.
        const pending = await tx.outboxMessage.findMany({
          where: {
            identityId: id,
            messageType: NOTIFICATION_REQUESTED_MESSAGE_TYPE,
            status: { in: ['pending', 'running', 'retryable'] },
          },
          select: { id: true, payloadJson: true },
        });
        const retiring = pending
          .filter((row) => {
            try {
              return isLegacyReminderRequest(
                lane,
                NotificationRequestedSchema.parse(JSON.parse(row.payloadJson)),
              );
            } catch {
              return false; // malformed envelopes cannot pass the materializer
            }
          })
          .map((row) => row.id);
        if (retiring.length)
          await tx.outboxMessage.updateMany({
            where: {
              identityId: id,
              id: { in: retiring },
              status: { in: ['pending', 'running', 'retryable'] },
            },
            data: {
              status: 'dead_letter',
              ownerToken: null,
              claimId: null,
              leaseExpiresAt: null,
              lastHeartbeatAt: null,
              fencingToken: { increment: 1 },
              lastError: `${lane.name} reminders moved to Desktop`,
            },
          });
        await tx.notificationDesktopCutover.update({
          where: { id },
          data: { [lane.cutoverColumn]: at, [lane.localColumn]: true },
        });
        return at;
      });
    },
    async rollback(id: string): Promise<void> {
      if (!(await ready(id, 'rollback')))
        throw new Error(`${lane.name} desktop reminder workers are not stopped`);
      await db.$transaction(async (tx) => {
        if (!(await lockReminderRouting(tx, id)))
          throw new Error(`${lane.name} account is inactive`);
        const watermark = await tx.notificationSyncEvent.aggregate({
          where: { identityId: id },
          _max: { streamPosition: true },
        });
        await tx.notificationDesktopCutover.updateMany({
          where: { id, protocolVersion: 1, [lane.localColumn]: true },
          data: {
            [lane.localColumn]: false,
            [lane.rollbackColumn]: clock(),
            [lane.resumeColumn]: watermark._max.streamPosition ?? 0,
          },
        });
      });
    },
  };
}
