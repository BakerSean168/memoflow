import type { PrismaClient } from '@memoflow/database';
import type { NotificationRequested } from '@memoflow/notification';
import {
  TASK_REMINDER_HANDLER_KEY,
  TASK_SCHEDULING_OWNER_TYPE,
  type TaskScheduleProjectionSource,
} from '@memoflow/task/schedule-projection';
import {
  TASK_REMINDER_BUSINESS_SOURCE,
  TASK_REMINDER_WORKFLOW_KEY,
} from '@memoflow/task/schedule-execution';

import {
  createReminderCloudFence,
  createIsolatedReminderCutover,
  type ReminderCutoverLane,
} from './reminder-cutover';

const lane: ReminderCutoverLane = {
  name: 'Task',
  ownerType: TASK_SCHEDULING_OWNER_TYPE,
  handlerKey: TASK_REMINDER_HANDLER_KEY,
  source: TASK_REMINDER_BUSINESS_SOURCE,
  workflowKey: TASK_REMINDER_WORKFLOW_KEY,
  receiptPrefix: 'TaskReminder_',
  localColumn: 'taskRemindersLocal',
  cutoverColumn: 'taskReminderCutoverAt',
  rollbackColumn: 'taskReminderRollbackAt',
  resumeColumn: 'taskReminderResumeWatermark',
};

export function createTaskReminderCloudFence(db: PrismaClient) {
  const fence = createReminderCloudFence(db, lane);
  return {
    ...fence,
    scopeCloudProjection(source: TaskScheduleProjectionSource): TaskScheduleProjectionSource {
      return {
        ...source,
        listPlanRefs: async () => fence.filterCloudRefs(await source.listPlanRefs()),
        async buildPlanProjection(planId, identityId) {
          return (await fence.allowsCloud(identityId))
            ? source.buildPlanProjection(planId, identityId)
            : { owner: source.buildPlanOwner(planId, identityId), desired: [] };
        },
      };
    },
    runRequestedMaterialization(envelope: NotificationRequested, materialize: () => Promise<void>) {
      return fence.runRequestedMaterialization(envelope, materialize, async (tx, envelope) => {
        const terminal = await tx.taskReminderConsumption.findUnique({
          where: { id: envelope.occurrenceKey },
          select: { occurrenceId: true, identityId: true, planId: true },
        });
        if (!terminal || terminal.identityId !== envelope.identityId) return false;
        const eligible = await tx.$queryRaw<{ id: string }[]>`
          SELECT o.id FROM task_occurrences o JOIN task_plans p ON p.id = o.plan_id
          WHERE p.id = ${terminal.planId}
            AND (${terminal.occurrenceId}::text IS NULL OR o.id = ${terminal.occurrenceId})
            AND o.identity_id = ${envelope.identityId}
            AND p.identity_id = ${envelope.identityId}
            AND o.status IN ('Pending','InProgress') AND o.deleted_at IS NULL
            AND p.status = 'Active' AND p.outcome = 'Open'
            AND p.deleted_at IS NULL AND p.archived_at IS NULL
          ORDER BY o.schedule_date, o.id LIMIT 1
          FOR NO KEY UPDATE OF o, p
        `;
        return eligible.length === 1;
      });
    },
  };
}

export function createIsolatedTaskReminderCutover(
  db: PrismaClient,
  ready: (identityId: string, phase: 'activate' | 'rollback') => Promise<boolean>,
  clock?: () => Date,
) {
  return createIsolatedReminderCutover(db, lane, ready, clock);
}
