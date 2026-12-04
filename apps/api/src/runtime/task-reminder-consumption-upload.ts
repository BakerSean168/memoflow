import type { Prisma } from '@memoflow/database';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import { buildTaskReminderNotificationRequest } from '@memoflow/task/schedule-execution';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { z } from 'zod';
import {
  PowerSyncNotificationEventWriteForbidden,
  type CrudBatchHooks,
} from '../modules/powersync/crud-executor';
import { lockTaskReminderRouting } from './task-reminder-cutover';

const key = z.string().trim().min(1).max(512);
const consumption = z.strictObject({
  identity_id: key.optional(),
  plan_id: key,
  occurrence_id: key,
  occurrence_key: key,
  schedule_revision: z.string().regex(/^TaskReminderSchedule_[0-9a-f-]{36}$/),
  due_at: z.number().int().safe().nonnegative(),
});

/** Authorized append-only replication; this does not run the Task scheduler. */
export function createTaskReminderConsumptionUpload(
  webWriter: NotificationRequestedWriterPort,
): NonNullable<CrudBatchHooks['onTaskReminderConsumption']> {
  return async (delegate, identityId, operation) => {
    const tx = delegate as unknown as Prisma.TransactionClient;
    const parsed = consumption.safeParse(operation.data);
    if (operation.op !== 'PUT' || !parsed.success)
      throw new PowerSyncNotificationEventWriteForbidden();
    const row = parsed.data;
    const id = derivePrefixedId('TaskReminder', [
      identityId,
      row.plan_id,
      row.occurrence_key,
      row.schedule_revision,
      String(row.due_at),
    ]);
    if (
      (row.identity_id !== undefined && row.identity_id !== identityId) ||
      operation.id !== id ||
      !(await lockTaskReminderRouting(tx, identityId))
    )
      throw new PowerSyncNotificationEventWriteForbidden();

    const control = await tx.notificationDesktopCutover.findUnique({ where: { id: identityId } });
    const start = control?.taskReminderCutoverAt?.getTime();
    const stop = control?.taskReminderRollbackAt?.getTime();
    if (
      control?.protocolVersion !== 1 ||
      start === undefined ||
      row.due_at < start ||
      (!control.taskRemindersLocal && (stop === undefined || row.due_at >= stop))
    )
      throw new PowerSyncNotificationEventWriteForbidden();

    const occurrence = await tx.taskOccurrence.findUnique({
      where: { planId_occurrenceKey: { planId: row.plan_id, occurrenceKey: row.occurrence_key } },
      select: {
        id: true,
        identityId: true,
        planId: true,
        occurrenceKey: true,
        status: true,
        deletedAt: true,
        plan: {
          select: { name: true, status: true, outcome: true, archivedAt: true, deletedAt: true },
        },
      },
    });
    if (
      occurrence?.identityId !== identityId ||
      occurrence.planId !== row.plan_id ||
      occurrence.occurrenceKey !== row.occurrence_key
    )
      throw new PowerSyncNotificationEventWriteForbidden();

    const saved = await tx.taskReminderConsumption.createMany({
      data: {
        id,
        identityId,
        planId: row.plan_id,
        occurrenceId: occurrence.id,
        occurrenceKey: row.occurrence_key,
        scheduleRevision: row.schedule_revision,
        dueAt: BigInt(row.due_at),
      },
      skipDuplicates: true,
    });
    if (!saved.count) {
      const existing = await tx.taskReminderConsumption.findUniqueOrThrow({ where: { id } });
      if (existing.identityId !== identityId || existing.occurrenceId !== occurrence.id)
        throw new PowerSyncNotificationEventWriteForbidden();
      return;
    }
    // The accepted occurrence already records the local effect. A later
    // completion does not delete the tombstone or materialize a stale Web item.
    if (
      occurrence.deletedAt ||
      !['Pending', 'InProgress'].includes(occurrence.status) ||
      occurrence.plan.deletedAt ||
      occurrence.plan.archivedAt ||
      occurrence.plan.status !== 'Active' ||
      occurrence.plan.outcome !== 'Open'
    )
      return;
    const request = buildTaskReminderNotificationRequest(
      identityId,
      id,
      occurrence.id,
      {
        taskTitle: occurrence.plan.name,
        reminderType: 'Absolute',
        reminderUnit: null,
        reminderValue: null,
      },
      null,
    );
    await webWriter.enqueueNotificationRequested(request, { txClient: tx, audience: 'web' });
  };
}
