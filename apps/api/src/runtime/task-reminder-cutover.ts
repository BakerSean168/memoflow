import type { Prisma, PrismaClient } from '@memoflow/database';
import type { NotificationRequested } from '@memoflow/notification-contracts';
import {
  NOTIFICATION_REQUESTED_MESSAGE_TYPE,
  NotificationRequestedSchema,
} from '@memoflow/notification-contracts';
import type { SchedulingPort } from '@memoflow/schedule-contracts';
import {
  TASK_REMINDER_HANDLER_KEY,
  TASK_SCHEDULING_OWNER_TYPE,
  type TaskScheduleProjectionSource,
} from '@memoflow/task/schedule-projection';
import {
  TASK_REMINDER_BUSINESS_SOURCE,
  TASK_REMINDER_WORKFLOW_KEY,
} from '@memoflow/task/schedule-execution';

export async function lockTaskReminderRouting(tx: Prisma.TransactionClient, id: string) {
  // The same account lock as the Notification cutover orders legacy generation
  // with publication/retirement. NO KEY UPDATE does not block child FK checks.
  const account = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM accounts WHERE id = ${id} AND status = 'Active' FOR NO KEY UPDATE
  `;
  return account.length === 1;
}

function legacyTaskRequest(envelope: NotificationRequested) {
  return (
    envelope.source === TASK_REMINDER_BUSINESS_SOURCE &&
    envelope.workflowKey === TASK_REMINDER_WORKFLOW_KEY &&
    !envelope.occurrenceKey.startsWith('TaskReminder_')
  );
}

async function allowsCloud(tx: Prisma.TransactionClient, id: string) {
  const row = await tx.notificationDesktopCutover.findUnique({
    where: { id },
    select: { protocolVersion: true, taskRemindersLocal: true },
  });
  return !row || (row.protocolVersion === 1 && !row.taskRemindersLocal);
}

export function createTaskReminderCloudFence(db: PrismaClient) {
  return {
    scopeCloudProjection(source: TaskScheduleProjectionSource): TaskScheduleProjectionSource {
      return {
        ...source,
        async listPlanRefs() {
          const refs = await source.listPlanRefs();
          const ids = [...new Set(refs.map((ref) => ref.identityId))];
          if (!ids.length) return refs;
          const rows = await db.notificationDesktopCutover.findMany({
            where: {
              id: { in: ids },
              OR: [{ taskRemindersLocal: true }, { protocolVersion: { not: 1 } }],
            },
            select: { id: true },
          });
          const retired = new Set(rows.map((row) => row.id));
          return refs.filter((ref) => !retired.has(ref.identityId));
        },
        async buildPlanProjection(planId, identityId) {
          return (await allowsCloud(db, identityId))
            ? source.buildPlanProjection(planId, identityId)
            : { owner: source.buildPlanOwner(planId, identityId), desired: [] };
        },
      };
    },
    scopeCloudReconcile(port: SchedulingPort): SchedulingPort {
      return {
        removeOwner: (owner) => port.removeOwner(owner),
        reconcile: (owner, desired) =>
          db.$transaction(async (tx) => {
            if (
              !(await lockTaskReminderRouting(tx, owner.identityId)) ||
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
        (await lockTaskReminderRouting(tx, identityId)) && (await allowsCloud(tx, identityId))
          ? run({ txClient: tx })
          : null,
      );
    },
    async runRequestedMaterialization(
      envelope: NotificationRequested,
      materialize: () => Promise<void>,
    ): Promise<void> {
      if (
        envelope.source !== TASK_REMINDER_BUSINESS_SOURCE ||
        envelope.workflowKey !== TASK_REMINDER_WORKFLOW_KEY
      )
        return materialize();
      await db.$transaction(async (tx) => {
        if (!(await lockTaskReminderRouting(tx, envelope.identityId))) return;
        if (legacyTaskRequest(envelope)) {
          if (await allowsCloud(tx, envelope.identityId)) await materialize();
          return;
        }
        // A desktop-consumed request is only eligible for Web presentation
        // while Task still allows it. Lock the current Owner facts through
        // materialization, not just through the first read.
        const terminal = await tx.taskReminderConsumption.findUnique({
          where: { id: envelope.occurrenceKey },
          select: { occurrenceId: true, identityId: true },
        });
        if (terminal?.identityId !== envelope.identityId) return;
        const eligible = await tx.$queryRaw<{ id: string }[]>`
          SELECT o.id FROM task_occurrences o JOIN task_plans p ON p.id = o.plan_id
          WHERE o.id = ${terminal.occurrenceId}
            AND o.identity_id = ${envelope.identityId}
            AND p.identity_id = ${envelope.identityId}
            AND o.status IN ('Pending','InProgress') AND o.deleted_at IS NULL
            AND p.status = 'Active' AND p.outcome = 'Open'
            AND p.deleted_at IS NULL AND p.archived_at IS NULL
          FOR NO KEY UPDATE OF o, p
        `;
        if (eligible.length === 1) await materialize();
      });
    },
  };
}

/** Cutover is currently available only to an explicitly isolated host. */
export function createIsolatedTaskReminderCutover(
  db: PrismaClient,
  ready: (identityId: string, phase: 'activate' | 'rollback') => Promise<boolean>,
  clock = () => new Date(),
) {
  return {
    async activate(id: string): Promise<Date> {
      if (!(await ready(id, 'activate')))
        throw new Error('Task desktop cutover prerequisites not proved');
      return db.$transaction(async (tx) => {
        if (!(await lockTaskReminderRouting(tx, id))) throw new Error('Task account is inactive');
        const control = await tx.notificationDesktopCutover.findUnique({ where: { id } });
        if (control?.mode !== 'desktop-local' || control.protocolVersion !== 1)
          throw new Error('Desktop Notification cutover must be active first');
        if (control.taskReminderCutoverAt) {
          if (control.taskRemindersLocal) return control.taskReminderCutoverAt;
          throw new Error('A rolled-back Task boundary cannot be reused');
        }
        const at = clock();
        await tx.scheduledInvocation.updateMany({
          where: {
            identityId: id,
            ownerType: TASK_SCHEDULING_OWNER_TYPE,
            handlerKey: TASK_REMINDER_HANDLER_KEY,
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
              return legacyTaskRequest(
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
              lastError: 'Task reminders moved to Desktop',
            },
          });
        await tx.notificationDesktopCutover.update({
          where: { id },
          data: { taskReminderCutoverAt: at, taskRemindersLocal: true },
        });
        return at;
      });
    },
    async rollback(id: string): Promise<void> {
      if (!(await ready(id, 'rollback')))
        throw new Error('Task desktop reminder workers are not stopped');
      await db.$transaction(async (tx) => {
        if (!(await lockTaskReminderRouting(tx, id))) throw new Error('Task account is inactive');
        const watermark = await tx.notificationSyncEvent.aggregate({
          where: { identityId: id },
          _max: { streamPosition: true },
        });
        await tx.notificationDesktopCutover.updateMany({
          where: { id, protocolVersion: 1, taskRemindersLocal: true },
          data: {
            taskRemindersLocal: false,
            taskReminderRollbackAt: clock(),
            taskReminderResumeWatermark: watermark._max.streamPosition ?? 0,
          },
        });
      });
    },
  };
}
