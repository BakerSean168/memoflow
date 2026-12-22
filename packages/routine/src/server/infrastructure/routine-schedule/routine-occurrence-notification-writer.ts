import { randomUUID } from '@memoflow/shared-primitives';
import {
  assertValidBusinessOperationReceipt,
  buildIdempotencyKeyString,
  type BusinessOperationReceipt,
} from '@memoflow/reliable-messaging-contracts';
import {
  NotificationCategory,
  NotificationChannelType,
  NotificationType,
  type NotificationRequested,
  type NotificationRequestedOutboxInput,
  type NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import type {
  RoutineOccurrenceNotificationRequestInput,
  RoutineOccurrenceNotificationWriterPort,
} from '../../domain/ports/routine-occurrence-notification-writer.port';

export const ROUTINE_NOTIFICATION_SOURCE = 'routine';

/**
 * Routine reminder generation is desktop-local. The retired cloud lane must not
 * materialize a queued Routine requested envelope into a cloud Fact, whether it
 * was written before retirement or by an old client. Task and Goal reminders
 * keep their own cutover fences.
 */
export function isRetiredRoutineReminderRequest(envelope: NotificationRequested): boolean {
  return (
    envelope.source === ROUTINE_NOTIFICATION_SOURCE &&
    envelope.workflowKey === 'routine.intervention'
  );
}

export function buildRoutineOccurrenceNotificationRequest(input: {
  readonly identityId: string;
  readonly routineId: string;
  readonly occurrenceKey: string;
  readonly notificationOccurrenceKey?: string;
  readonly scheduledFor: number;
  readonly sourceRevision: string | number | null;
  readonly routineName: string;
  readonly routineDescription?: string | null;
}): RoutineOccurrenceNotificationRequestInput {
  return {
    identityId: input.identityId,
    routineId: input.routineId,
    occurrenceKey: input.occurrenceKey,
    ...(input.notificationOccurrenceKey
      ? { notificationOccurrenceKey: input.notificationOccurrenceKey }
      : {}),
    scheduledFor: input.scheduledFor,
    sourceRevision: input.sourceRevision,
    title: `例行提醒：${input.routineName}`,
    content: input.routineDescription ?? `已到「${input.routineName}」的执行时间。`,
  };
}

/** Durable `notification.requested` envelope for one committed routine occurrence. */
export function buildRoutineNotificationRequestedOutboxInput(
  input: RoutineOccurrenceNotificationRequestInput,
  options?: { operationIdFactory?: () => string },
): NotificationRequestedOutboxInput {
  const operationId =
    input.operationId ?? options?.operationIdFactory?.() ?? `routine-requested:${randomUUID()}`;
  const notificationOccurrenceKey = input.notificationOccurrenceKey ?? input.occurrenceKey;
  const idempotencyKey = buildIdempotencyKeyString({
    identityId: input.identityId,
    source: ROUTINE_NOTIFICATION_SOURCE,
    occurrenceKey: notificationOccurrenceKey,
  });
  return {
    operationId,
    envelope: {
      identityId: input.identityId,
      source: ROUTINE_NOTIFICATION_SOURCE,
      occurrenceKey: notificationOccurrenceKey,
      idempotencyKey,
      workflowKey: 'routine.intervention',
      relatedEntity: { type: 'routine', id: input.routineId },
      content: {
        title: input.title,
        content: input.content,
        type: NotificationType.Reminder,
        category: NotificationCategory.Reminder,
      },
      suggestedChannels: [NotificationChannelType.InApp, NotificationChannelType.Desktop],
      actions: [
        {
          kind: 'owner-command',
          actionKey: 'complete',
          labelKey: 'routine.action.complete',
          owner: { type: 'routine-occurrence', id: input.occurrenceKey },
          commandKey: 'routine.complete',
          input: {
            routineId: input.routineId,
            occurrenceKey: input.occurrenceKey,
          },
        },
        {
          kind: 'owner-command',
          actionKey: 'snooze-10m',
          labelKey: 'routine.action.snooze10m',
          owner: { type: 'routine-occurrence', id: input.occurrenceKey },
          commandKey: 'routine.snooze',
          input: {
            routineId: input.routineId,
            occurrenceKey: input.occurrenceKey,
            durationMs: 600000,
          },
        },
      ],
      correlationId: operationId,
      causationId: operationId,
    },
  };
}

/**
 * Adapts the shared NotificationRequested durable writer to the Routine-owned
 * occurrence notification seam. Local/Desktop runtimes use this adapter so a
 * due occurrence produces the same canonical NotificationRequested envelope
 * as the Scheduler/WallClock lane instead of inventing a parallel presenter.
 */
export function createRoutineOccurrenceNotificationWriter(
  writer: NotificationRequestedWriterPort,
): RoutineOccurrenceNotificationWriterPort {
  return {
    async enqueueRoutineOccurrenceRequested(input, options) {
      const outboxInput = buildRoutineNotificationRequestedOutboxInput(input);
      return writer.enqueueNotificationRequested(outboxInput, {
        txClient: options?.transaction?.client,
      });
    },
  };
}

/**
 * In-memory NotificationRequested writer honoring the durable envelope's
 * idempotency key. A replay of the same envelope is a no-op that returns the
 * stable receipt — the assertion used by crash/retry no-duplicate tests.
 */
export function createInMemoryRoutineNotificationWriter(options?: {
  readonly now?: () => number;
}): RoutineOccurrenceNotificationWriterPort & {
  readonly rows: readonly NotificationRequestedOutboxInput[];
} {
  const now = options?.now ?? Date.now;
  const rows: NotificationRequestedOutboxInput[] = [];
  return {
    rows,
    async enqueueRoutineOccurrenceRequested(input) {
      const envelope = buildRoutineNotificationRequestedOutboxInput(input);
      const existing = rows.find(
        (row) => row.envelope.idempotencyKey === envelope.envelope.idempotencyKey,
      );
      if (existing) {
        return toReceipt(existing, now());
      }
      rows.push(envelope);
      return toReceipt(envelope, now());
    },
  };
}

function toReceipt(
  row: NotificationRequestedOutboxInput,
  finishedAt: number,
): BusinessOperationReceipt {
  return assertValidBusinessOperationReceipt({
    schemaVersion: 1,
    operationId: row.operationId,
    identityId: row.envelope.identityId,
    source: row.envelope.source,
    occurrenceKey: row.envelope.occurrenceKey,
    idempotencyKey: row.envelope.idempotencyKey,
    status: 'succeeded',
    attempt: 1,
    lease: null,
    lastError: null,
    nextRetryAt: null,
    deadLetterAt: null,
    correlationId: row.correlationId ?? null,
    causationId: row.causationId ?? null,
    attemptsHistory: [],
    createdAt: new Date(finishedAt).toISOString(),
    updatedAt: new Date(finishedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
  });
}
