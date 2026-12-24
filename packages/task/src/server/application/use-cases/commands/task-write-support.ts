import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import {
  error,
  fail,
  ok,
  type Result,
  ResultErrorException,
  type ResultError,
} from '@memoflow/transport-contracts/result';
import type { TaskPlan } from '../../../domain/aggregates/task-plan';
import type { ITaskOccurrenceRepository } from '../../../domain/repositories/i-task-occurrence-repository';
import {
  TaskLabelOwnershipError,
  type ITaskPlanRepository,
} from '../../../domain/repositories/i-task-plan-repository';
import { mapInfraErrorToFailure } from '@memoflow/utils/errors';
import { OptimisticConcurrencyError } from '../../../domain/errors/optimistic-concurrency.error';

export interface TaskWriteRepositories {
  /** 完整事务（complete 等）需要模板读取；仅实例操作（uncomplete）可省略。 */
  readonly planRepository?: ITaskPlanRepository;
  readonly occurrenceRepository: ITaskOccurrenceRepository;
}

export interface TaskWriteTransactionRunner {
  run<T>(work: (repositories: TaskWriteRepositories) => Promise<T>): Promise<T>;
}

export function createInlineTaskWriteTransactionRunner(
  repositories: TaskWriteRepositories,
): TaskWriteTransactionRunner {
  return {
    run: (work) => work(repositories),
  };
}

export function mapTaskWriteErrorToResultError(
  error: unknown,
  fallbackMessage: string,
): ResultError {
  if (error instanceof TaskLabelOwnershipError) {
    return {
      code: error.code,
      message: error.message,
      cause: error,
    };
  }
  if (error instanceof OptimisticConcurrencyError) {
    return {
      code: 'CONFLICT',
      message: error.message,
      context: {
        aggregateName: error.aggregateName,
        aggregateId: error.aggregateId,
      },
      cause: error,
    };
  }
  if (error instanceof ResultErrorException) {
    const ctx = (error as { context?: Record<string, unknown> }).context;
    const cause = (error as { cause?: unknown }).cause ?? error;
    return { code: 'BAD_REQUEST', message: error.message, context: ctx, cause };
  }

  const mapped = mapInfraErrorToFailure(error, fallbackMessage);
  return { ...mapped.publicError, cause: mapped.diagnostic?.cause };
}

/** Finish potentially slow cross-module reads before opening the write
 * transaction. Only a freshly loaded, owner-scoped plan may be edited. */
export async function editTaskPlan(
  runner: TaskWriteTransactionRunner,
  time: UserTimeContextPort,
  identityId: string,
  id: string,
  edit: (plan: TaskPlan) => void,
): Promise<Result<TaskPlanClientDTO>> {
  try {
    const context = await time.getUserTimeContext(identityId);
    return await runner.run(async ({ planRepository }) => {
      const plan = await planRepository!.findByIdForIdentity(identityId, id);
      if (!plan || plan.deletedAt !== null) return error('NOT_FOUND', `TaskPlan ${id} not found`);
      edit(plan);
      await planRepository!.save(plan);
      return ok(plan.toClientDTOAt(context));
    });
  } catch (caught) {
    return fail(mapTaskWriteErrorToResultError(caught, 'Failed to update task plan'));
  }
}
