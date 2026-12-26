import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createDesktopDurableReminderParticipant,
  type DesktopDurableReminderConfig,
} from '@memoflow/host-runtime';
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

type GoalLocalReminderConfig = DesktopDurableReminderConfig<
  TimeContext,
  GoalReminderScheduledPayload
>;

export type GoalLocalReminderCutoverReader = NonNullable<
  GoalLocalReminderConfig['readSyncedCutover']
>;

export type GoalLocalReminderConsumption = NonNullable<GoalLocalReminderConfig['consumption']>;

export interface GoalLocalReminderOptions {
  readonly identityId: string;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly notifications: DesktopLocalNotificationPort;
  readonly isActive: () => boolean | Promise<boolean>;
  readonly onWithdrawn?: (notificationId: string) => void | Promise<void>;
  /** Explicit ledger boundary id override for non-desktop hosts. Defaults to desktop cutover id. */
  readonly cutoverId?: string;
  /** Explicit synced cutover boundary reader override. Defaults to desktop cutover table. */
  readonly readSyncedCutover?: GoalLocalReminderCutoverReader;
  /** Explicit terminal consumption store override. Defaults to desktop consumption table. */
  readonly consumption?: GoalLocalReminderConsumption;
}

function createDesktopGoalLocalReminderPolicy(identityId: string): {
  readonly cutoverId: string;
  readonly readSyncedCutover: GoalLocalReminderCutoverReader;
  readonly consumption: GoalLocalReminderConsumption;
} {
  return {
    cutoverId: derivePrefixedId('GoalLocalReminderCutover', [identityId]),
    readSyncedCutover: async (tx) => {
      const row = await tx.getOptional<{ goal_reminder_cutover_at: string }>(
        "SELECT goal_reminder_cutover_at FROM notification_desktop_cutovers WHERE id = ? AND protocol_version = 1 AND mode = 'desktop-local' AND goal_reminders_local = 1",
        [identityId],
      );
      const at = row ? Date.parse(row.goal_reminder_cutover_at) : NaN;
      return Number.isSafeInteger(at) ? at : null;
    },
    consumption: {
      has: async (tx, id) =>
        !!(await tx.getOptional(
          'SELECT id FROM goal_reminder_consumptions WHERE identity_id = ? AND id = ?',
          [identityId, id],
        )),
      write: async (tx, intent) => {
        await tx.execute(
          `
            INSERT INTO goal_reminder_consumptions
              (id, identity_id, goal_id, schedule_revision, due_at, trigger_type, trigger_value)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
          [
            intent.key,
            identityId,
            intent.ownerId,
            intent.sourceRevision,
            intent.dueAt,
            intent.payload.triggerType,
            intent.payload.triggerValue,
          ],
        );
      },
    },
  };
}

export function createGoalLocalReminderPowerSync(
  db: IElectronDatabase,
  options: GoalLocalReminderOptions,
) {
  const { identityId } = options;
  const desktopPolicy = createDesktopGoalLocalReminderPolicy(identityId);
  return createDesktopDurableReminderParticipant<TimeContext, GoalReminderScheduledPayload>(db, {
    ...options,
    kind: 'goal',
    cutoverId: options.cutoverId ?? desktopPolicy.cutoverId,
    readSyncedCutover: options.readSyncedCutover ?? desktopPolicy.readSyncedCutover,
    consumption: options.consumption ?? desktopPolicy.consumption,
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
        UNION ALL SELECT id, goal_reminders_local, goal_reminder_cutover_at
          FROM notification_desktop_cutovers WHERE id = ?
      `,
        [identityId, identityId, identityId],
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
