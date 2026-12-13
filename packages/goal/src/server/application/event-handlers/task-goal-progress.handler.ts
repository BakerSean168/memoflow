import { GoalRecordAuthorship, GoalRecordSourceType } from '@memoflow/goal-contracts';
import {
  TaskGoalSettlementSourceType,
  TaskGoalRecordingMode,
  type TaskGoalProgressApplyEventV2,
  type TaskGoalProgressOutboxEventV2,
  type TaskGoalSettlementSource,
} from '@memoflow/task-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import type { IGoalRecordRepository, IGoalRepository } from '../../domain';
import { CreateGoalRecordUseCase } from '../use-cases/commands/create-goal-record.use-case';
import { RemoveTaskGoalContributionUseCase } from '../use-cases/commands/remove-task-goal-contribution.use-case';
import type { GoalWriteTransactionRunner } from '../use-cases/commands/goal-write-support';

export interface TaskGoalProgressHandler {
  handle(event: TaskGoalProgressOutboxEventV2): Promise<void>;
}

type CreateGoalRecordPort = Pick<CreateGoalRecordUseCase, 'execute'>;
type RemoveTaskContributionPort = Pick<RemoveTaskGoalContributionUseCase, 'execute'>;

/**
 * Goal-owned consumer for the durable Task -> Goal V2 contract.
 *
 * The event names the settlement source explicitly; Goal never infers Task
 * semantics from contribution triggers or re-reads Task repositories.
 */
export class GoalTaskProgressHandler implements TaskGoalProgressHandler {
  constructor(
    private readonly createGoalRecord: CreateGoalRecordPort,
    private readonly removeTaskContribution: RemoveTaskContributionPort,
  ) {}

  async handle(event: TaskGoalProgressOutboxEventV2): Promise<void> {
    if (event.schemaVersion !== 2 || event.eventType !== 'task.goal-progress-requested') {
      throw new Error(`Unsupported Task -> Goal event contract: ${event.eventType}`);
    }

    if (event.action === 'revert') {
      for (const settlementSource of event.sources) {
        const source = toGoalRecordSource(settlementSource);
        const result = await this.removeTaskContribution.execute(
          String(event.identityId),
          source.type,
          source.id,
          settlementSource.sourceVersion,
        );
        if (!result.ok) {
          throw new ResultErrorException(
            `Task -> Goal removal failed (${result.error.code})`,
            result.error.code,
            undefined,
            result.error.context,
            undefined,
            result.error,
          );
        }
      }
      return;
    }

    const source = toGoalRecordSource(event.source);
    const { note, authorship } = taskContributionMetadata(event, event.source.type);
    const result = await this.createGoalRecord.execute(
      String(event.goalId),
      String(event.keyResultId),
      {
        value: event.value,
        note,
        source,
        sourceVersion: event.source.sourceVersion,
        authorship,
        recordedAt: event.occurredAt,
      },
      String(event.identityId),
    );

    if (!result.ok) {
      throw new ResultErrorException(
        `Task -> Goal delivery failed (${result.error.code})`,
        result.error.code,
        undefined,
        result.error.context,
        undefined,
        result.error,
      );
    }
  }
}

export async function retractTaskContributionInTransaction(
  goalRepository: IGoalRepository,
  goalRecordRepository: IGoalRecordRepository,
  identityId: string,
  source: TaskGoalSettlementSource,
): Promise<void> {
  const target = toGoalRecordSource(source);
  const result = await RemoveTaskGoalContributionUseCase.inTransaction(
    goalRepository,
    goalRecordRepository,
    identityId,
    target.type,
    target.id,
    source.sourceVersion,
  );
  if (!result.ok) throw new ResultErrorException(result.error.message, result.error.code);
}

function toGoalRecordSource(source: TaskGoalSettlementSource) {
  return source.type === TaskGoalSettlementSourceType.TaskPlan
    ? { type: GoalRecordSourceType.TaskPlan, id: source.id }
    : { type: GoalRecordSourceType.TaskOccurrence, id: source.id };
}

export function createGoalTaskProgressHandler(
  goalRepository: IGoalRepository,
  goalRecordRepository: IGoalRecordRepository,
  transactionRunner: GoalWriteTransactionRunner,
): TaskGoalProgressHandler {
  return new GoalTaskProgressHandler(
    new CreateGoalRecordUseCase(goalRepository, goalRecordRepository, transactionRunner),
    new RemoveTaskGoalContributionUseCase(goalRepository, goalRecordRepository, transactionRunner),
  );
}

/** Recovery and ordinary delivery must agree on ownership and user notes. */
export function taskContributionMetadata(
  event: Pick<TaskGoalProgressApplyEventV2, 'taskTitle' | 'note' | 'recordingMode'>,
  type: TaskGoalSettlementSource['type'],
) {
  const prompted = event.recordingMode === TaskGoalRecordingMode.PromptedUserMeasurement;
  if (prompted && type !== TaskGoalSettlementSourceType.TaskOccurrence) {
    throw new Error('Prompted measurement requires TaskOccurrence source');
  }
  return {
    authorship: prompted
      ? GoalRecordAuthorship.TaskUserMeasurement
      : GoalRecordAuthorship.TaskAutomatic,
    note: prompted
      ? (event.note ?? undefined)
      : type === TaskGoalSettlementSourceType.TaskPlan
        ? `任务计划完成: ${event.taskTitle}`
        : `任务实例完成: ${event.taskTitle}`,
  };
}
