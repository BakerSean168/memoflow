import type { IDomainEvent } from '@memoflow/shared-primitives';
import {
  TaskGoalBindingTrigger,
  TaskGoalRecordingMode,
  TaskGoalMeasurementSchema,
  TaskGoalProgressConfigurationSchema,
  TaskGoalSettlementSourceType,
  TaskPlanOutcome,
  type TaskGoalProgressOutboxEventV2,
  type TaskOccurrenceCompletedEvent,
  type TaskPlanOutcomeChangedEvent,
  type TaskUncompletedEvent,
} from '@memoflow/task-contracts';

export interface TaskGoalOutboxRecord {
  eventId: string;
  identityId: string;
  taskOccurrenceId: string;
  taskPlanId: string;
  goalId: string;
  keyResultId: string;
  /** Settlement source identity; delivery is FIFO within one key. */
  settlementKey: string;
  /** Business occurrence time (ms); orders events within one settlement key. */
  occurredAtMs: number;
  payload: string;
  occurredAt: Date;
}

export interface TaskGoalOutboxWriter {
  append(record: TaskGoalOutboxRecord): Promise<void>;
}

/**
 * Converts eligible Task completion / correction events into the durable V2
 * settlement contract. Link-only Tasks deliberately return null on completion.
 */
export function toTaskGoalOutboxRecord(event: IDomainEvent): TaskGoalOutboxRecord | null {
  if (event.eventType === 'task:occurrence-uncompleted') {
    const payload = event.payload as TaskUncompletedEvent;
    const eventId = `task-goal-revert:occurrence:${String(payload.taskOccurrenceId)}:${payload.uncompletedAt}`;
    const durableEvent: TaskGoalProgressOutboxEventV2 = {
      eventId,
      schemaVersion: 2,
      eventType: 'task.goal-progress-requested',
      action: 'revert',
      identityId: payload.identityId,
      taskOccurrenceId: payload.taskOccurrenceId,
      taskPlanId: payload.taskPlanId,
      sources: [
        {
          type: TaskGoalSettlementSourceType.TaskOccurrence,
          id: String(payload.taskOccurrenceId),
          sourceVersion: payload.occurrenceVersion,
        },
      ],
      occurredAt: payload.uncompletedAt,
    };

    return outboxRecord({
      eventId,
      identityId: String(payload.identityId),
      taskOccurrenceId: String(payload.taskOccurrenceId),
      taskPlanId: String(payload.taskPlanId),
      durableEvent,
      occurredAt: event.occurredAt,
    });
  }

  if (event.eventType === 'task:plan-outcome-changed') {
    return planOutcomeSettlementRecord(
      event.payload as TaskPlanOutcomeChangedEvent,
      event.occurredAt,
    );
  }

  if (event.eventType !== 'task:occurrence-completed') return null;

  const payload = event.payload as TaskOccurrenceCompletedEvent;
  const binding = payload.goalBinding;
  const rule = binding ? TaskGoalProgressConfigurationSchema.parse(binding).progressRule : null;
  const settlement =
    rule?.mode === 'Prompt' && payload.goalMeasurement
      ? {
          recordingMode: TaskGoalRecordingMode.PromptedUserMeasurement,
          ...TaskGoalMeasurementSchema.parse(payload.goalMeasurement),
        }
      : rule?.mode === 'Fixed' && rule.trigger === TaskGoalBindingTrigger.EachCompletion
        ? { recordingMode: TaskGoalRecordingMode.FixedAutomatic, value: rule.value }
        : null;
  if (!binding?.keyResultId || !settlement) return null;

  const source = {
    type: TaskGoalSettlementSourceType.TaskOccurrence,
    id: String(payload.taskOccurrenceId),
    sourceVersion: payload.occurrenceVersion,
  } as const;
  const eventId = `task-goal-apply:${source.type}:${source.id}:${payload.completedAt}`;
  const durableEvent: TaskGoalProgressOutboxEventV2 = {
    eventId,
    schemaVersion: 2,
    eventType: 'task.goal-progress-requested',
    action: 'apply',
    identityId: payload.identityId,
    taskOccurrenceId: payload.taskOccurrenceId,
    taskPlanId: payload.taskPlanId,
    goalId: binding.goalId,
    keyResultId: binding.keyResultId,
    ...settlement,
    source,
    taskTitle: payload.taskTitle,
    occurredAt: payload.completedAt,
  };

  return outboxRecord({
    eventId,
    identityId: String(payload.identityId),
    taskOccurrenceId: String(payload.taskOccurrenceId),
    taskPlanId: String(payload.taskPlanId),
    goalId: String(binding.goalId),
    keyResultId: String(binding.keyResultId),
    durableEvent,
    occurredAt: event.occurredAt,
  });
}

function planOutcomeSettlementRecord(
  payload: TaskPlanOutcomeChangedEvent,
  occurredAt: Date,
): TaskGoalOutboxRecord | null {
  const binding = payload.goalBinding;
  const rule = binding ? TaskGoalProgressConfigurationSchema.parse(binding).progressRule : null;
  const contribution = rule?.mode === 'Fixed' ? rule : null;
  if (
    !binding ||
    !contribution ||
    !binding.keyResultId ||
    contribution.trigger !== TaskGoalBindingTrigger.PlanCompletion ||
    payload.previousOutcome === payload.nextOutcome
  ) {
    return null;
  }

  if (payload.nextOutcome === TaskPlanOutcome.Succeeded) {
    const eventId = `task-goal-plan-apply:${String(payload.taskPlanId)}:v${payload.settlementVersion}`;
    const durableEvent: TaskGoalProgressOutboxEventV2 = {
      eventId,
      schemaVersion: 2,
      eventType: 'task.goal-progress-requested',
      action: 'apply',
      identityId: payload.identityId,
      taskOccurrenceId: payload.triggeringTaskOccurrenceId,
      taskPlanId: payload.taskPlanId,
      goalId: binding.goalId,
      keyResultId: binding.keyResultId,
      recordingMode: TaskGoalRecordingMode.FixedAutomatic,
      value: contribution.value,
      source: {
        type: TaskGoalSettlementSourceType.TaskPlan,
        id: String(payload.taskPlanId),
        sourceVersion: payload.settlementVersion,
      },
      taskTitle: payload.taskTitle,
      occurredAt: payload.changedAt,
    };
    return outboxRecord({
      eventId,
      identityId: String(payload.identityId),
      taskOccurrenceId: String(payload.triggeringTaskOccurrenceId),
      taskPlanId: String(payload.taskPlanId),
      goalId: String(binding.goalId),
      keyResultId: String(binding.keyResultId),
      durableEvent,
      occurredAt,
    });
  }

  if (payload.previousOutcome === TaskPlanOutcome.Succeeded) {
    const eventId = `task-goal-plan-revert:${String(payload.taskPlanId)}:v${payload.settlementVersion}`;
    const durableEvent: TaskGoalProgressOutboxEventV2 = {
      eventId,
      schemaVersion: 2,
      eventType: 'task.goal-progress-requested',
      action: 'revert',
      identityId: payload.identityId,
      taskOccurrenceId: payload.triggeringTaskOccurrenceId,
      taskPlanId: payload.taskPlanId,
      sources: [
        {
          type: TaskGoalSettlementSourceType.TaskPlan,
          id: String(payload.taskPlanId),
          sourceVersion: payload.settlementVersion,
        },
      ],
      occurredAt: payload.changedAt,
    };
    return outboxRecord({
      eventId,
      identityId: String(payload.identityId),
      taskOccurrenceId: String(payload.triggeringTaskOccurrenceId),
      taskPlanId: String(payload.taskPlanId),
      durableEvent,
      occurredAt,
    });
  }

  return null;
}

function outboxRecord(input: {
  eventId: string;
  identityId: string;
  taskOccurrenceId: string;
  taskPlanId: string;
  goalId?: string;
  keyResultId?: string;
  durableEvent: TaskGoalProgressOutboxEventV2;
  occurredAt: Date;
}): TaskGoalOutboxRecord {
  return {
    eventId: input.eventId,
    identityId: input.identityId,
    taskOccurrenceId: input.taskOccurrenceId,
    taskPlanId: input.taskPlanId,
    goalId: input.goalId ?? '',
    keyResultId: input.keyResultId ?? '',
    settlementKey: settlementKeyOf(input.durableEvent),
    occurredAtMs: input.durableEvent.occurredAt,
    payload: JSON.stringify(input.durableEvent),
    occurredAt: input.occurredAt,
  };
}

function settlementKeyOf(event: TaskGoalProgressOutboxEventV2): string {
  const source = event.action === 'apply' ? event.source : event.sources[0];
  return `${source.type}:${source.id}`;
}
