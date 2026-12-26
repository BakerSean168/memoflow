import {
  createDesktopDurableReminderParticipant,
  type DesktopDurableReminderConfig,
} from '@memoflow/host-runtime';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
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
import {
  PowerSyncTaskPlanRepository,
  PowerSyncTaskOccurrenceRepository,
} from './adapters/powersync';
import {
  createTaskScheduleProjectionSource,
  taskReminderTarget,
  type TaskReminderScheduledPayload,
} from './schedule-projection-source';
import {
  buildTaskReminderNotificationRequest,
  TASK_REMINDER_BUSINESS_SOURCE,
} from './task-reminder-fire.handler';

const logger = createLogger('DurableLocalTaskReminder');
type TaskLocalReminderConfig = DesktopDurableReminderConfig<
  TimeContext,
  TaskReminderScheduledPayload
>;

export type TaskLocalReminderCutoverReader = NonNullable<
  TaskLocalReminderConfig['readSyncedCutover']
>;

export type TaskLocalReminderConsumption = NonNullable<TaskLocalReminderConfig['consumption']>;

export interface TaskLocalReminderOptions {
  readonly identityId: string;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly notifications: DesktopLocalNotificationPort;
  readonly isActive: () => boolean | Promise<boolean>;
  readonly onWithdrawn?: (notificationId: string) => void | Promise<void>;
  /** Explicit ledger boundary id override for non-desktop hosts. Defaults to desktop cutover id. */
  readonly cutoverId?: string;
  /** Explicit synced cutover boundary reader override. Defaults to desktop cutover table. */
  readonly readSyncedCutover?: TaskLocalReminderCutoverReader;
  /** Explicit terminal consumption store override. Defaults to desktop consumption table. */
  readonly consumption?: TaskLocalReminderConsumption;
}

function createDesktopTaskLocalReminderPolicy(identityId: string): {
  readonly cutoverId: string;
  readonly readSyncedCutover: TaskLocalReminderCutoverReader;
  readonly consumption: TaskLocalReminderConsumption;
} {
  return {
    cutoverId: derivePrefixedId('TaskLocalReminderCutover', [identityId]),
    readSyncedCutover: async (tx) => {
      const row = await tx.getOptional<{ task_reminder_cutover_at: string }>(
        "SELECT task_reminder_cutover_at FROM notification_desktop_cutovers WHERE id = ? AND protocol_version = 1 AND mode = 'desktop-local' AND task_reminders_local = 1",
        [identityId],
      );
      const at = row ? Date.parse(row.task_reminder_cutover_at) : NaN;
      return Number.isSafeInteger(at) ? at : null;
    },
    consumption: {
      has: async (tx, id) =>
        !!(await tx.getOptional(
          'SELECT id FROM task_reminder_consumptions WHERE identity_id = ? AND id = ?',
          [identityId, id],
        )),
      write: async (tx, intent) => {
        await tx.execute(
          `
              INSERT INTO task_reminder_consumptions
                (id, identity_id, plan_id, occurrence_id, occurrence_key, schedule_revision, due_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `,
          [
            intent.key,
            identityId,
            intent.ownerId,
            intent.payload.reminderType === 'Absolute' ? null : intent.payload.occurrenceId,
            intent.payload.reminderType === 'Absolute' ? null : intent.occurrenceKey,
            intent.sourceRevision,
            intent.dueAt,
          ],
        );
      },
    },
  };
}

const watchSql = `
  SELECT id, version, updated_at FROM task_plans WHERE identity_id = ?
  UNION ALL SELECT id, version, updated_at FROM task_occurrences WHERE identity_id = ?
  UNION ALL SELECT id, revision, updated_at FROM user_preference_records WHERE identity_id = ?
  UNION ALL SELECT id, task_reminders_local, task_reminder_cutover_at
    FROM notification_desktop_cutovers WHERE id = ?
`;

export function createTaskLocalReminderPowerSync(
  db: IElectronDatabase,
  options: TaskLocalReminderOptions,
) {
  const { identityId } = options;
  const desktopPolicy = createDesktopTaskLocalReminderPolicy(identityId);
  return createDesktopDurableReminderParticipant<TimeContext, TaskReminderScheduledPayload>(db, {
    ...options,
    kind: 'task',
    cutoverId: options.cutoverId ?? desktopPolicy.cutoverId,
    readSyncedCutover: options.readSyncedCutover ?? desktopPolicy.readSyncedCutover,
    consumption: options.consumption ?? desktopPolicy.consumption,
    readTime: () => options.userTimeContextPort.getUserTimeContext(identityId),
    project(tx, localCutoverAt, time) {
      const source = createTaskScheduleProjectionSource({
        taskPlanRepository: new PowerSyncTaskPlanRepository(tx),
        taskOccurrenceRepository: new PowerSyncTaskOccurrenceRepository(tx),
        userTimeContextPort: { getUserTimeContext: async () => time },
        localCutoverAt,
      });
      return {
        listOwnerIds: async () =>
          (await source.listPlanRefs())
            .filter((ref) => ref.identityId === identityId)
            .map((ref) => ref.planId),
        build: async (planId) =>
          (await source.buildPlanProjection(planId, identityId)).desired.map((intent) => ({
            key: intent.schedulingKey,
            ownerId: planId,
            occurrenceKey:
              intent.payload.reminderType === 'Absolute'
                ? intent.schedulingKey
                : (intent.payload.occurrenceKey ?? intent.payload.occurrenceId),
            sourceRevision: String(intent.sourceRevision),
            dueAt: intent.runAt,
            payload: intent.payload,
          })),
      };
    },
    async makeRequest({ key, payload }, tx) {
      if (payload.reminderType === 'Absolute') {
        // Resolve the display target inside the same sweep transaction as
        // consumption. It is never part of the schedule or the receipt.
        const plan = await new PowerSyncTaskPlanRepository(tx).findByIdForIdentity(
          identityId,
          payload.planId,
        );
        const target = taskReminderTarget(
          await new PowerSyncTaskOccurrenceRepository(tx).findByPlanId(payload.planId, identityId),
        );
        if (!plan || !target) throw new Error('Task reminder lost its target during the sweep');
        return buildTaskReminderNotificationRequest(
          identityId,
          key,
          target.id,
          {
            taskTitle: plan.title,
            reminderType: 'Absolute',
            reminderUnit: null,
            reminderValue: null,
          },
          NotificationChannelType.Desktop,
        );
      }
      return buildTaskReminderNotificationRequest(
        identityId,
        key,
        payload.occurrenceId,
        payload,
        NotificationChannelType.Desktop,
      );
    },
    notificationKey: (id) =>
      buildIdempotencyKeyString({
        identityId,
        source: TASK_REMINDER_BUSINESS_SOURCE,
        occurrenceKey: id,
      }),
    readOwnNotificationKey: (value) => {
      const key = parseIdempotencyKeyString(value);
      return key?.source === TASK_REMINDER_BUSINESS_SOURCE &&
        key.occurrenceKey.startsWith('TaskReminder_')
        ? { identityId: key.identityId, reminderId: key.occurrenceKey }
        : null;
    },
    subscribe(wake: () => void): () => void {
      const controller = new AbortController();
      const watched = db.watch?.(watchSql, [identityId, identityId, identityId, identityId], {
        signal: controller.signal,
      });
      if (watched)
        void (async () => {
          try {
            for await (const _ of watched) {
              if (controller.signal.aborted) break;
              wake();
            }
          } catch (error) {
            if (!controller.signal.aborted)
              logger.warn('Task local reminder watch stopped; compensation stays active', {
                error,
              });
          }
        })();
      return () => controller.abort();
    },
  });
}
