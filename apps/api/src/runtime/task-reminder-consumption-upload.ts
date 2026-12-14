import type { Prisma } from '@memoflow/database';
import type { NotificationRequestedWriterPort } from '@memoflow/notification';
import { buildTaskReminderNotificationRequest } from '@memoflow/task/schedule-execution';
import { absoluteTaskReminderIdentity } from '@memoflow/task/schedule-projection';
import { TaskReminderConfigSchema } from '@memoflow/task-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { z } from 'zod';
import {
  PowerSyncNotificationEventWriteForbidden,
  type CrudBatchHooks,
} from '../modules/powersync/crud-executor';
import { lockReminderRouting } from './reminder-cutover';

const key = z.string().trim().min(1).max(512);
const consumption = z.strictObject({
  identity_id: key.optional(),
  plan_id: key,
  occurrence_id: key.nullish(),
  occurrence_key: key.nullish(),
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
    const absolute = absoluteTaskReminderIdentity(identityId, row.plan_id, row.due_at);
    const planLevel = row.occurrence_key == null;
    if (
      planLevel !== (row.occurrence_id == null) ||
      (planLevel && row.schedule_revision !== absolute.revision)
    )
      throw new PowerSyncNotificationEventWriteForbidden();
    const id =
      row.occurrence_key == null
        ? absolute.consumptionId
        : derivePrefixedId('TaskReminder', [
            identityId,
            row.plan_id,
            row.occurrence_key,
            row.schedule_revision,
            String(row.due_at),
          ]);
    if (
      (row.identity_id !== undefined && row.identity_id !== identityId) ||
      operation.id !== id ||
      !(await lockReminderRouting(tx, identityId))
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

    const plan = await tx.taskPlan.findFirst({
      where: { id: row.plan_id, identityId },
      select: {
        name: true,
        status: true,
        outcome: true,
        archivedAt: true,
        deletedAt: true,
        reminderConfig: true,
      },
    });
    if (!plan) throw new PowerSyncNotificationEventWriteForbidden();
    const occurrence =
      row.occurrence_key == null
        ? await tx.taskOccurrence.findFirst({
            where: {
              identityId,
              planId: row.plan_id,
              deletedAt: null,
              status: { in: ['Pending', 'InProgress'] },
            },
            orderBy: [{ scheduleDate: 'asc' }, { id: 'asc' }],
            select: { id: true, status: true, deletedAt: true },
          })
        : await tx.taskOccurrence.findFirst({
            where: { identityId, planId: row.plan_id, occurrenceKey: row.occurrence_key },
            select: { id: true, status: true, deletedAt: true },
          });
    if (!planLevel && !occurrence) throw new PowerSyncNotificationEventWriteForbidden();

    const occurrenceId = planLevel ? null : occurrence!.id;
    const saved = await tx.taskReminderConsumption.createMany({
      data: {
        id,
        identityId,
        planId: row.plan_id,
        occurrenceId,
        occurrenceKey: row.occurrence_key ?? null,
        scheduleRevision: row.schedule_revision,
        dueAt: BigInt(row.due_at),
      },
      skipDuplicates: true,
    });
    if (!saved.count) {
      const existing = await tx.taskReminderConsumption.findUniqueOrThrow({ where: { id } });
      if (
        existing.identityId !== identityId ||
        existing.occurrenceId !== occurrenceId ||
        existing.planId !== row.plan_id
      )
        throw new PowerSyncNotificationEventWriteForbidden();
      return;
    }
    // The accepted occurrence already records the local effect. A later
    // completion does not delete the tombstone or materialize a stale Web item.
    if (
      !occurrence ||
      occurrence.deletedAt ||
      !['Pending', 'InProgress'].includes(occurrence.status) ||
      plan.deletedAt ||
      plan.archivedAt ||
      plan.status !== 'Active' ||
      plan.outcome !== 'Open'
    )
      return;
    if (planLevel) {
      const config =
        plan.reminderConfig && TaskReminderConfigSchema.parse(JSON.parse(plan.reminderConfig));
      if (
        !config ||
        !config.enabled ||
        !config.triggers.some(
          (trigger) => trigger.type === 'Absolute' && trigger.absoluteTime === row.due_at,
        )
      )
        return;
    }
    const request = buildTaskReminderNotificationRequest(
      identityId,
      id,
      occurrence.id,
      {
        taskTitle: plan.name,
        reminderType: 'Absolute',
        reminderUnit: null,
        reminderValue: null,
      },
      null,
    );
    await webWriter.enqueueNotificationRequested(request, { txClient: tx, audience: 'web' });
  };
}
