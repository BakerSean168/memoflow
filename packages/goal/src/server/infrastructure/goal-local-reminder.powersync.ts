import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { createDesktopDurableReminderParticipant } from '@memoflow/host-runtime';
import {
  NotificationChannelType,
  type DesktopLocalNotificationPort,
} from '@memoflow/notification-contracts';
import {
  buildIdempotencyKeyString,
  parseIdempotencyKeyString,
} from '@memoflow/reliable-messaging-contracts';
import type { TimeContext, UserTimeContextPort } from '@memoflow/time';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { createLogger } from '@memoflow/utils/logger';
import { GoalPowerSyncRepository } from './adapters/powersync/goal-powersync.repository';
import {
  createGoalScheduleProjectionSource,
  type GoalReminderScheduledPayload,
} from './schedule-projection-source';
import {
  buildGoalReminderNotificationRequest,
  GOAL_REMINDER_NOTIFICATION_SOURCE,
} from './goal-reminder-fire.handler';

const logger = createLogger('DurableLocalGoalReminder');

export interface GoalLocalReminderOptions {
  readonly identityId: string;
  readonly cutoverAt: number;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly notifications: DesktopLocalNotificationPort;
  readonly isActive: () => boolean | Promise<boolean>;
  readonly onWithdrawn?: (notificationId: string) => void | Promise<void>;
}

export function createGoalLocalReminderPowerSync(
  db: IElectronDatabase,
  options: GoalLocalReminderOptions,
) {
  const { identityId } = options;
  return createDesktopDurableReminderParticipant<TimeContext, GoalReminderScheduledPayload>(db, {
    ...options,
    kind: 'goal',
    cutoverId: derivePrefixedId('GoalLocalReminderCutover', [identityId]),
    readTime: () => options.userTimeContextPort.getUserTimeContext(identityId),
    project(tx, localCutoverAt, time) {
      const source = createGoalScheduleProjectionSource({
        goalRepository: new GoalPowerSyncRepository(tx),
        userTimeContextPort: { getUserTimeContext: async () => time },
        localCutoverAt,
      });
      return {
        listOwnerIds: async () =>
          (await source.listGoalRefs())
            .filter((ref) => ref.identityId === identityId)
            .map((ref) => ref.goalId),
        build: async (goalId) =>
          (await source.buildGoalPlan(goalId, identityId)).desired.map((intent) => ({
            key: intent.schedulingKey,
            ownerId: goalId,
            occurrenceKey: goalId,
            sourceRevision: String(intent.sourceRevision),
            dueAt: intent.runAt,
            payload: intent.payload,
          })),
      };
    },
    makeRequest: ({ key, payload }) =>
      buildGoalReminderNotificationRequest(
        identityId,
        key,
        {
          id: payload.goalId,
          name: payload.goalTitle,
          summary: payload.goalSummary ?? null,
        },
        payload,
        NotificationChannelType.Desktop,
      ),
    notificationKey: (id) =>
      buildIdempotencyKeyString({
        identityId,
        source: GOAL_REMINDER_NOTIFICATION_SOURCE,
        occurrenceKey: id,
      }),
    readOwnNotificationKey: (value) => {
      const key = parseIdempotencyKeyString(value);
      return key?.source === GOAL_REMINDER_NOTIFICATION_SOURCE &&
        key.occurrenceKey.startsWith('GoalReminder_')
        ? { identityId: key.identityId, reminderId: key.occurrenceKey }
        : null;
    },
    subscribe(wake) {
      const controller = new AbortController();
      const watched = db.watch?.(
        `
        SELECT id, version, updated_at FROM goals WHERE identity_id = ?
        UNION ALL SELECT id, revision, updated_at FROM user_preference_records WHERE identity_id = ?
      `,
        [identityId, identityId],
        { signal: controller.signal },
      );
      if (watched)
        void (async () => {
          try {
            for await (const _ of watched) {
              if (controller.signal.aborted) break;
              wake();
            }
          } catch (error) {
            if (!controller.signal.aborted)
              logger.warn('Goal local reminder watch stopped; compensation stays active', {
                error,
              });
          }
        })();
      return () => controller.abort();
    },
  });
}
