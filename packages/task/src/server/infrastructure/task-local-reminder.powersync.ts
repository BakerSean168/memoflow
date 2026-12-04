import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  NotificationChannelType,
  type DesktopLocalNotificationPort,
} from '@memoflow/notification-contracts';
import {
  buildIdempotencyKeyString,
  parseIdempotencyKeyString,
} from '@memoflow/reliable-messaging-contracts';
import type { ScheduledIntent } from '@memoflow/schedule-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { createLogger } from '@memoflow/utils/logger';
import {
  PowerSyncTaskPlanRepository,
  PowerSyncTaskOccurrenceRepository,
} from './adapters/powersync';
import {
  createTaskScheduleProjectionSource,
  type TaskReminderScheduledPayload,
} from './schedule-projection-source';
import {
  buildTaskReminderNotificationRequest,
  TASK_REMINDER_BUSINESS_SOURCE,
} from './task-reminder-fire.handler';

const logger = createLogger('DurableLocalTaskReminder');
type Intent = ScheduledIntent<TaskReminderScheduledPayload>;
type State = 'pending' | 'consumed' | 'superseded' | 'revoked' | 'closed';
interface PlanRow {
  id: string;
  plan_id: string;
  occurrence_key: string;
  due_at: number;
  state: State;
}
export interface TaskLocalReminderOptions {
  readonly identityId: string;
  readonly cutoverAt: number;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly notifications: DesktopLocalNotificationPort;
  readonly isActive: () => boolean | Promise<boolean>;
  readonly onWithdrawn?: (notificationId: string) => void | Promise<void>;
}

const watchSql = `
  SELECT id, version, updated_at FROM task_plans WHERE identity_id = ?
  UNION ALL SELECT id, version, updated_at FROM task_occurrences WHERE identity_id = ?
  UNION ALL SELECT id, revision, updated_at FROM user_preference_records WHERE identity_id = ?
`;

export function createTaskLocalReminderPowerSync(
  db: IElectronDatabase,
  options: TaskLocalReminderOptions,
) {
  const { identityId, userTimeContextPort, notifications } = options;
  if (!identityId.trim() || !Number.isSafeInteger(options.cutoverAt)) {
    throw new TypeError('Task local reminders require an owner and a valid cutover instant');
  }
  const cutoverId = derivePrefixedId('TaskLocalReminderCutover', [identityId]);
  const source = (tx: IElectronDatabaseTransaction, cutoverAt: number, time: UserTimeContextPort) =>
    createTaskScheduleProjectionSource({
      taskPlanRepository: new PowerSyncTaskPlanRepository(tx),
      taskOccurrenceRepository: new PowerSyncTaskOccurrenceRepository(tx),
      userTimeContextPort: time,
      localCutoverAt: cutoverAt,
    });
  const updateState = (tx: IElectronDatabaseTransaction, id: string, state: State) =>
    tx.execute('UPDATE task_local_reminder_plans SET state = ? WHERE identity_id = ? AND id = ?', [
      state,
      identityId,
      id,
    ]);

  return {
    async sweep(at: number): Promise<number | null> {
      if (!(await options.isActive())) return null;
      const timeContext = await userTimeContextPort.getUserTimeContext(identityId);
      const time = { getUserTimeContext: async () => timeContext };
      const withdrawn: string[] = [];
      const nextDue = await db.writeTransaction(async (tx) => {
        const cutover = await tx.getOptional<{ cutover_at: number }>(
          'SELECT cutover_at FROM task_local_reminder_cutovers WHERE id = ? AND identity_id = ?',
          [cutoverId, identityId],
        );
        const cutoverAt = cutover?.cutover_at ?? options.cutoverAt;
        if (!cutover) {
          await tx.execute(
            'INSERT INTO task_local_reminder_cutovers (id, identity_id, cutover_at) VALUES (?, ?, ?)',
            [cutoverId, identityId, cutoverAt],
          );
        }
        if (at < cutoverAt) return cutoverAt;
        const owner = source(tx, cutoverAt, time);
        const plans = (await owner.listPlanRefs()).filter((ref) => ref.identityId === identityId);
        const desired = new Map<string, Intent>();
        for (const plan of plans) {
          const projection = await owner.buildPlanProjection(plan.planId, identityId);
          for (const reminder of projection.desired) desired.set(reminder.schedulingKey, reminder);
        }
        const previous = await tx.getAll<PlanRow>(
          'SELECT id, plan_id, occurrence_key, due_at, state FROM task_local_reminder_plans WHERE identity_id = ?',
          [identityId],
        );
        const seen = new Map(previous.map((row) => [row.id, row]));
        for (const row of previous) {
          if (desired.has(row.id)) continue;
          if (row.state === 'pending') {
            await updateState(tx, row.id, 'revoked');
          } else if (row.state === 'consumed') {
            const cancelled = await notifications.revoke(
              {
                identityId,
                idempotencyKey: buildIdempotencyKeyString({
                  identityId,
                  source: TASK_REMINDER_BUSINESS_SOURCE,
                  occurrenceKey: row.id,
                }),
                at,
              },
              { txClient: tx },
            );
            await updateState(tx, row.id, 'closed');
            if (cancelled) withdrawn.push(cancelled);
          }
        }

        let next: number | null = null;
        const dueByOccurrence = new Map<string, Intent[]>();
        for (const intent of desired.values()) {
          const row = seen.get(intent.schedulingKey);
          if (row && row.state !== 'pending' && row.state !== 'revoked') continue;
          const occurrenceKey = intent.payload.occurrenceKey ?? intent.payload.occurrenceId;
          if (!row) {
            await tx.execute(
              `INSERT INTO task_local_reminder_plans
                (id, identity_id, plan_id, occurrence_key, schedule_revision, due_at, state)
                VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
              [
                intent.schedulingKey,
                identityId,
                intent.payload.planId,
                occurrenceKey,
                intent.sourceRevision,
                intent.runAt,
              ],
            );
          } else if (row.state === 'revoked') {
            if (intent.runAt <= at) continue;
            await updateState(tx, intent.schedulingKey, 'pending');
          }
          if (intent.runAt <= at) {
            const group = JSON.stringify([intent.payload.planId, occurrenceKey]);
            const due = dueByOccurrence.get(group) ?? [];
            due.push(intent);
            dueByOccurrence.set(group, due);
          } else {
            next = next === null ? intent.runAt : Math.min(next, intent.runAt);
          }
        }
        for (const batch of dueByOccurrence.values()) {
          batch.sort((a, b) => b.runAt - a.runAt || a.schedulingKey.localeCompare(b.schedulingKey));
          const [latest, ...missed] = batch;
          if (!latest) continue;
          await notifications.enqueueNotificationRequested(
            buildTaskReminderNotificationRequest(
              identityId,
              latest.schedulingKey,
              latest.payload.occurrenceId,
              latest.payload,
              NotificationChannelType.Desktop,
            ),
            { txClient: tx },
          );
          await updateState(tx, latest.schedulingKey, 'consumed');
          for (const intent of missed) await updateState(tx, intent.schedulingKey, 'superseded');
        }
        return next;
      });
      for (const id of withdrawn) await options.onWithdrawn?.(id);
      return nextDue;
    },

    subscribe(wake: () => void): () => void {
      const controller = new AbortController();
      const watched = db.watch?.(watchSql, [identityId, identityId, identityId], {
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

    async allowsNotification(owner: string, idempotencyKey: string): Promise<boolean> {
      const key = parseIdempotencyKeyString(idempotencyKey);
      if (
        key?.source !== TASK_REMINDER_BUSINESS_SOURCE ||
        !key.occurrenceKey.startsWith('TaskReminder_')
      )
        return true;
      if (owner !== identityId || key.identityId !== owner || !(await options.isActive()))
        return false;
      const row = await db.getOptional<PlanRow>(
        'SELECT id, plan_id, occurrence_key, due_at, state FROM task_local_reminder_plans WHERE id = ? AND identity_id = ?',
        [key.occurrenceKey, owner],
      );
      if (row?.state !== 'consumed') return false;
      const projection = await source(db, row.due_at, userTimeContextPort).buildPlanProjection(
        row.plan_id,
        identityId,
      );
      return projection.desired.some((intent) => intent.schedulingKey === row.id);
    },
  };
}
