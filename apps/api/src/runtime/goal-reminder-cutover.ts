import type { PrismaClient } from '@memoflow/database';
import { ReminderTriggerType } from '@memoflow/goal-contracts';
import {
  GOAL_REMINDER_NOTIFICATION_SOURCE,
  GOAL_REMINDER_WORKFLOW_KEY,
  readEligibleGoalReminder,
} from '@memoflow/goal/schedule-execution';
import {
  GOAL_REMINDER_HANDLER_KEY,
  GOAL_SCHEDULING_OWNER_TYPE,
  type GoalScheduleProjectionSource,
} from '@memoflow/goal/schedule-projection';
import type { NotificationRequested } from '@memoflow/notification';
import { z } from 'zod';
import {
  createReminderCloudFence,
  createIsolatedReminderCutover,
  type ReminderCutoverLane,
} from './reminder-cutover';

export const goalReminderTriggerTypeSchema = z.enum(ReminderTriggerType);
const lane: ReminderCutoverLane = {
  name: 'Goal',
  ownerType: GOAL_SCHEDULING_OWNER_TYPE,
  handlerKey: GOAL_REMINDER_HANDLER_KEY,
  source: GOAL_REMINDER_NOTIFICATION_SOURCE,
  workflowKey: GOAL_REMINDER_WORKFLOW_KEY,
  receiptPrefix: 'GoalReminder_',
  localColumn: 'goalRemindersLocal',
  cutoverColumn: 'goalReminderCutoverAt',
  rollbackColumn: 'goalReminderRollbackAt',
  resumeColumn: 'goalReminderResumeWatermark',
};

export function createGoalReminderCloudFence(db: PrismaClient) {
  const fence = createReminderCloudFence(db, lane);
  return {
    ...fence,
    scopeCloudProjection(source: GoalScheduleProjectionSource): GoalScheduleProjectionSource {
      return {
        ...source,
        listGoalRefs: async () => fence.filterCloudRefs(await source.listGoalRefs()),
        async buildGoalPlan(goalId, identityId) {
          return (await fence.allowsCloud(identityId))
            ? source.buildGoalPlan(goalId, identityId)
            : { owner: source.buildGoalOwner(goalId, identityId), desired: [] };
        },
      };
    },
    runRequestedMaterialization(envelope: NotificationRequested, materialize: () => Promise<void>) {
      return fence.runRequestedMaterialization(envelope, materialize, async (tx, envelope) => {
        const receipt = await tx.goalReminderConsumption.findUnique({
          where: { id: envelope.occurrenceKey },
        });
        if (!receipt || receipt.identityId !== envelope.identityId) return false;
        const trigger = goalReminderTriggerTypeSchema.safeParse(receipt.triggerType);
        if (!trigger.success) return false;
        const current = await readEligibleGoalReminder(tx, receipt.identityId, receipt.goalId, {
          triggerType: trigger.data,
          triggerValue: receipt.triggerValue,
        });
        return current.owned && current.eligible !== null;
      });
    },
  };
}

export function createIsolatedGoalReminderCutover(
  db: PrismaClient,
  ready: (identityId: string, phase: 'activate' | 'rollback') => Promise<boolean>,
  clock?: () => Date,
) {
  return createIsolatedReminderCutover(db, lane, ready, clock);
}
