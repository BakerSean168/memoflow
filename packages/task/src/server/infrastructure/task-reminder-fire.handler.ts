/**
 * Task reminder fire: durable NotificationRequested handler.
 *
 * Registered (composition-only) against the neutral `ScheduledHandlerRegistry`
 * under handler key `task.reminder.fire` (TASK-3102). Execution re-reads the
 * Task occurrence at fire time, validates it is still schedulable, and emits a
 * durable `NotificationRequested` envelope through the shared outbox so the
 * Notification runtime can materialize the Fact + delivery plan independently
 * of this handler's commit.
 */
import { z } from 'zod';
import {
  NotificationCategory,
  NotificationChannelType,
  NotificationRequestedSchema,
  NotificationType,
  type NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import type {
  ScheduledHandlerRegistration,
  ScheduledInvocationContext,
  ScheduledHandlerResult,
} from '@memoflow/schedule-contracts';
import {
  ReminderTimeUnit,
  TaskOccurrenceStatus,
  TaskReminderType,
  TaskPlanStatus,
  type TaskPlanServerDTO,
} from '@memoflow/task-contracts';
import type { ITaskOccurrenceRepository } from '../domain/repositories/i-task-occurrence-repository';
import type { ITaskPlanRepository } from '../domain/repositories/i-task-plan-repository';
import {
  TASK_REMINDER_HANDLER_KEY,
  absoluteTaskReminderIdentity,
  taskReminderTarget,
  taskReminderWallClock,
  TASK_REMINDER_PAYLOAD_VERSION,
  type TaskReminderScheduledPayload,
} from './schedule-projection-source';

/** Neutral business source for task reminder NotificationRequested envelopes. */
export const TASK_REMINDER_BUSINESS_SOURCE = 'task';

/** Workflow/topic key shared by every task reminder notification Fact. */
export const TASK_REMINDER_WORKFLOW_KEY = 'task.reminder';

export type TaskReminderSkipReason =
  | 'TASK_OCCURRENCE_NOT_FOUND'
  | 'TASK_OCCURRENCE_UNAVAILABLE'
  | 'TASK_PLAN_UNAVAILABLE'
  | 'TASK_REMINDER_CONFIG_STALE'
  | 'TASK_OCCURRENCE_STALE'
  | 'TASK_REMINDER_DESKTOP_OWNED';

export const TaskReminderScheduledPayloadSchema = z.discriminatedUnion('reminderType', [
  z.strictObject({
    planId: z.string().min(1),
    reminderType: z.literal('Absolute'),
    reminderAbsoluteTime: z.number(),
  }),
  z.strictObject({
    planId: z.string().min(1),
    reminderType: z.literal('Relative'),
    occurrenceId: z.string().min(1),
    occurrenceKey: z.string().min(1).nullable(),
    taskTitle: z.string().min(1),
    reminderValue: z.number(),
    reminderUnit: z.nativeEnum(ReminderTimeUnit),
    reminderAbsoluteTime: z.null(),
    wallClock: z.string().min(1),
    anchorTime: z.number(),
    reminderTime: z.number(),
  }),
]);

interface TaskReminderPresentation {
  readonly taskTitle: string;
  readonly reminderType: TaskReminderType;
  readonly reminderUnit: ReminderTimeUnit | null;
  readonly reminderValue: number | null;
}

export type ParsedTaskReminderScheduledPayload = z.infer<typeof TaskReminderScheduledPayloadSchema>;

/**
 * Deterministic outbox operation id for one schedulingKey. Deriving the id
 * from the canonical business identity keeps crash-replay idempotent even when
 * the writer's idempotencyKey guard races with re-execution.
 */
export function buildTaskReminderOperationId(schedulingKey: string): string {
  return `task-reminder:${schedulingKey}`;
}

export interface CreateTaskReminderScheduledHandlerRegistrationDeps {
  readonly taskOccurrenceRepository: Pick<
    ITaskOccurrenceRepository,
    'findByIdForIdentity' | 'findByPlanId'
  >;
  readonly taskPlanRepository: Pick<ITaskPlanRepository, 'findByIdForIdentity'>;
  readonly notificationRequestedWriter: NotificationRequestedWriterPort;
  readonly deliveryChannel?: NotificationChannelType;
  readonly runCloudReminder?: <T>(
    identityId: string,
    run: (options?: { txClient: unknown }) => Promise<T>,
  ) => Promise<T | null>;
}

function taskReminderContent(taskTitle: string, payload: TaskReminderPresentation): string {
  if (
    payload.reminderType === 'Relative' &&
    payload.reminderValue !== null &&
    payload.reminderUnit
  ) {
    return `任务「${taskTitle}」的提前 ${payload.reminderValue}${payload.reminderUnit} 提醒已到达。`;
  }
  return `任务「${taskTitle}」已到达提醒时间。`;
}

function skipped(
  reason: TaskReminderSkipReason,
  message: string,
  result: Record<string, unknown>,
): ScheduledHandlerResult {
  return { status: 'skipped', reason, result };
}

/** Which trigger a scheduled payload was projected from (must match the plan). */
function reminderTriggerIdentity(input: {
  type: TaskReminderType;
  absoluteTime: number | null;
  relativeValue: number | null;
  relativeUnit: ReminderTimeUnit | null;
}): string {
  if (input.type === TaskReminderType.Absolute) {
    return `absolute:${String(input.absoluteTime)}`;
  }
  return `relative:${String(input.relativeValue)}:${String(input.relativeUnit)}`;
}

export function taskReminderSkippedReasonFromPlan(
  plan: TaskPlanServerDTO | null,
  planId: string,
  payload: ParsedTaskReminderScheduledPayload,
): { keep: true } | { keep: false; reason: TaskReminderSkipReason; message: string } {
  if (!plan) {
    return {
      keep: false,
      reason: 'TASK_PLAN_UNAVAILABLE',
      message: `TaskPlan '${planId}' no longer exists; reminder is not fireable.`,
    };
  }
  if (plan.deletedAt !== null) {
    return {
      keep: false,
      reason: 'TASK_PLAN_UNAVAILABLE',
      message: `TaskPlan '${planId}' is deleted; reminder is not fireable.`,
    };
  }
  if (plan.status !== TaskPlanStatus.Active) {
    return {
      keep: false,
      reason: 'TASK_PLAN_UNAVAILABLE',
      message: `TaskPlan '${planId}' status is '${plan.status}', not 'Active'; reminder is not fireable.`,
    };
  }
  if (!plan.reminderConfig?.enabled || plan.reminderConfig.triggers.length === 0) {
    return {
      keep: false,
      reason: 'TASK_PLAN_UNAVAILABLE',
      message: `TaskPlan '${planId}' reminders are disabled; reminder is not fireable.`,
    };
  }
  // Re-read of Task truth: the scheduled payload was projected from a precise
  // trigger. If the reminder config changed (type/value/unit/absolute time) or
  // the trigger was removed, the old invocation is stale and must not notify.
  const scheduledIdentity = reminderTriggerIdentity({
    type: payload.reminderType,
    absoluteTime: payload.reminderAbsoluteTime,
    relativeValue: payload.reminderType === 'Relative' ? payload.reminderValue : null,
    relativeUnit: payload.reminderType === 'Relative' ? payload.reminderUnit : null,
  });
  const stillConfigured = plan.reminderConfig.triggers.some(
    (trigger) => reminderTriggerIdentity(trigger) === scheduledIdentity,
  );
  if (!stillConfigured) {
    return {
      keep: false,
      reason: 'TASK_REMINDER_CONFIG_STALE',
      message:
        `TaskPlan '${planId}' no longer configures reminder '${scheduledIdentity}'; ` +
        'the scheduled invocation is stale and is not fireable.',
    };
  }
  return { keep: true };
}

export function buildTaskReminderNotificationRequest(
  identityId: string,
  schedulingKey: string,
  canonicalOccurrenceId: string,
  payload: TaskReminderPresentation,
  deliveryChannel: NotificationChannelType | null = NotificationChannelType.Push,
) {
  const taskTitle = payload.taskTitle;
  const envelope = NotificationRequestedSchema.parse({
    identityId,
    source: TASK_REMINDER_BUSINESS_SOURCE,
    occurrenceKey: schedulingKey,
    idempotencyKey: buildIdempotencyKeyString({
      identityId,
      source: TASK_REMINDER_BUSINESS_SOURCE,
      occurrenceKey: schedulingKey,
    }),
    workflowKey: TASK_REMINDER_WORKFLOW_KEY,
    topic: TASK_REMINDER_WORKFLOW_KEY,
    relatedEntity: {
      type: 'Task',
      id: canonicalOccurrenceId,
    },
    content: {
      title: `任务提醒：${taskTitle}`,
      content: taskReminderContent(taskTitle, payload),
      type: NotificationType.Reminder,
      category: NotificationCategory.Task,
    },
    suggestedChannels: deliveryChannel
      ? [NotificationChannelType.InApp, deliveryChannel]
      : [NotificationChannelType.InApp],
    correlationId: schedulingKey,
    causationId: schedulingKey,
  });

  return {
    operationId: buildTaskReminderOperationId(schedulingKey),
    envelope,
    correlationId: schedulingKey,
    causationId: schedulingKey,
  };
}

export function createTaskReminderScheduledHandlerRegistration(
  deps: CreateTaskReminderScheduledHandlerRegistrationDeps,
): ScheduledHandlerRegistration<TaskReminderScheduledPayload> {
  return {
    handlerKey: TASK_REMINDER_HANDLER_KEY,
    payloadVersion: TASK_REMINDER_PAYLOAD_VERSION,
    validatePayload(payload: unknown): TaskReminderScheduledPayload {
      return TaskReminderScheduledPayloadSchema.parse(payload);
    },
    handler: {
      async execute(
        context: ScheduledInvocationContext<TaskReminderScheduledPayload>,
      ): Promise<ScheduledHandlerResult> {
        const { identityId, schedulingKey, payload } = context;
        const fire = async (options?: { txClient: unknown }): Promise<ScheduledHandlerResult> => {
          const occurrence =
            payload.reminderType === 'Absolute'
              ? taskReminderTarget(
                  await deps.taskOccurrenceRepository.findByPlanId(payload.planId, identityId),
                )
              : await deps.taskOccurrenceRepository.findByIdForIdentity(
                  identityId,
                  payload.occurrenceId,
                );
          if (!occurrence) {
            return skipped(
              'TASK_OCCURRENCE_NOT_FOUND',
              'Task has no eligible occurrence; reminder is not fireable.',
              { planId: payload.planId },
            );
          }
          if (occurrence.deletedAt !== null) {
            return skipped(
              'TASK_OCCURRENCE_UNAVAILABLE',
              `TaskOccurrence '${occurrence.id}' is deleted; reminder is not fireable.`,
              {
                occurrenceId: occurrence.id,
                status: occurrence.status,
              },
            );
          }
          if (
            occurrence.status !== TaskOccurrenceStatus.Pending &&
            occurrence.status !== TaskOccurrenceStatus.InProgress
          ) {
            return skipped(
              'TASK_OCCURRENCE_UNAVAILABLE',
              `TaskOccurrence '${occurrence.id}' status is '${occurrence.status}', not pending/in-progress; reminder is not fireable.`,
              {
                occurrenceId: occurrence.id,
                status: occurrence.status,
              },
            );
          }
          if (
            occurrence.planId !== payload.planId ||
            (payload.reminderType === 'Relative' &&
              (occurrence.occurrenceKey !== payload.occurrenceKey ||
                taskReminderWallClock(occurrence) !== payload.wallClock))
          ) {
            return skipped(
              'TASK_OCCURRENCE_STALE',
              `TaskOccurrence '${occurrence.id}' moved to a newer occurrence; stale reminder is not fireable.`,
              {
                occurrenceId: occurrence.id,
                staleOccurrence: payload.reminderType === 'Relative' ? payload.occurrenceKey : null,
                currentOccurrence: occurrence.occurrenceKey,
              },
            );
          }

          const planId = String(occurrence.planId);
          const plan = await deps.taskPlanRepository.findByIdForIdentity(identityId, planId);
          const currentPlan = plan?.toServerDTO() ?? null;
          const planDecision = taskReminderSkippedReasonFromPlan(currentPlan, planId, payload);
          if (!planDecision.keep) {
            return skipped(planDecision.reason, planDecision.message, {
              occurrenceId: occurrence.id,
              planId,
            });
          }

          const request = buildTaskReminderNotificationRequest(
            identityId,
            payload.reminderType === 'Absolute'
              ? absoluteTaskReminderIdentity(identityId, planId, payload.reminderAbsoluteTime)
                  .schedulingKey
              : schedulingKey,
            String(occurrence.id),
            payload.reminderType === 'Absolute'
              ? {
                  taskTitle: currentPlan!.name,
                  reminderType: 'Absolute',
                  reminderValue: null,
                  reminderUnit: null,
                }
              : payload,
            deps.deliveryChannel,
          );
          const receipt = options
            ? await deps.notificationRequestedWriter.enqueueNotificationRequested(request, options)
            : await deps.notificationRequestedWriter.enqueueNotificationRequested(request);

          return {
            status: 'succeeded',
            result: {
              occurrenceId: occurrence.id,
              planId,
              schedulingKey,
              notificationOperationId: receipt.operationId,
              notificationStatus: receipt.status,
            },
          };
        };
        const result = deps.runCloudReminder
          ? await deps.runCloudReminder(identityId, fire)
          : await fire();
        return (
          result ??
          skipped('TASK_REMINDER_DESKTOP_OWNED', 'The Task reminder now runs on Desktop.', {
            planId: payload.planId,
          })
        );
      },
    },
  };
}
