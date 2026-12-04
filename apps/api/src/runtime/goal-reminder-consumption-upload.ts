import type { Prisma } from '@memoflow/database';
import {
  buildGoalReminderNotificationRequest,
  readEligibleGoalReminder,
} from '@memoflow/goal/schedule-execution';
import type { NotificationRequestedWriterPort } from '@memoflow/notification';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { z } from 'zod';
import {
  PowerSyncNotificationEventWriteForbidden,
  type CrudBatchHooks,
} from '../modules/powersync/crud-executor';
import { goalReminderTriggerTypeSchema } from './goal-reminder-cutover';
import { lockReminderRouting } from './reminder-cutover';

const key = z.string().trim().min(1).max(512);
const consumption = z.strictObject({
  identity_id: key.optional(),
  goal_id: key,
  schedule_revision: z.string().regex(/^GoalReminderSchedule_[0-9a-f-]{36}$/),
  due_at: z.number().int().safe().nonnegative(),
  trigger_type: goalReminderTriggerTypeSchema,
  trigger_value: z.number(),
});

/** Accept a desktop terminal, not a request to run the Goal scheduler. */
export function createGoalReminderConsumptionUpload(
  webWriter: NotificationRequestedWriterPort,
): NonNullable<CrudBatchHooks['onGoalReminderConsumption']> {
  return async (delegate, identityId, operation) => {
    const tx = delegate as unknown as Prisma.TransactionClient;
    const parsed = consumption.safeParse(operation.data);
    if (operation.op !== 'PUT' || !parsed.success)
      throw new PowerSyncNotificationEventWriteForbidden();
    const row = parsed.data;
    const id = derivePrefixedId('GoalReminder', [
      identityId,
      row.goal_id,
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
    const start = control?.goalReminderCutoverAt?.getTime();
    const stop = control?.goalReminderRollbackAt?.getTime();
    if (
      control?.protocolVersion !== 1 ||
      start === undefined ||
      row.due_at < start ||
      (!control.goalRemindersLocal && (stop === undefined || row.due_at >= stop))
    )
      throw new PowerSyncNotificationEventWriteForbidden();

    const trigger = { triggerType: row.trigger_type, triggerValue: row.trigger_value };
    const goal = await readEligibleGoalReminder(tx, identityId, row.goal_id, trigger);
    if (!goal.owned) throw new PowerSyncNotificationEventWriteForbidden();

    const saved = await tx.goalReminderConsumption.createMany({
      data: {
        id,
        identityId,
        goalId: row.goal_id,
        scheduleRevision: row.schedule_revision,
        dueAt: BigInt(row.due_at),
        ...trigger,
      },
      skipDuplicates: true,
    });
    if (!saved.count) {
      const existing = await tx.goalReminderConsumption.findUniqueOrThrow({ where: { id } });
      if (
        existing.identityId !== identityId ||
        existing.goalId !== row.goal_id ||
        existing.scheduleRevision !== row.schedule_revision ||
        existing.dueAt !== BigInt(row.due_at) ||
        existing.triggerType !== trigger.triggerType ||
        existing.triggerValue !== trigger.triggerValue
      )
        throw new PowerSyncNotificationEventWriteForbidden();
      return;
    }
    if (!goal.eligible) return;
    const request = buildGoalReminderNotificationRequest(identityId, id, goal.eligible, {
      ...trigger,
      target: goal.eligible.target,
    });
    await webWriter.enqueueNotificationRequested(request, { txClient: tx, audience: 'web' });
  };
}
