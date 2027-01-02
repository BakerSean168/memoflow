import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import {
  error,
  fail,
  ok,
  type Result,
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
import { taskWriteFailureFor } from './task-write-failures';

export interface TaskOccurrenceWriteRepositories {
  readonly occurrenceRepository: ITaskOccurrenceRepository;
}

export interface TaskWriteRepositories extends TaskOccurrenceWriteRepositories {
  readonly planRepository: ITaskPlanRepository;
}

export interface TaskWriteTransactionRunner<Repositories = TaskWriteRepositories> {
  run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
}

export function createInlineTaskWriteTransactionRunner<
  Repositories extends TaskOccurrenceWriteRepositories,
>(repositories: Repositories): TaskWriteTransactionRunner<Repositories> {
  return { run: (work) => work(repositories) };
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
  const mapped = mapInfraErrorToFailure(error, fallbackMessage);
  return {
    ...mapped.publicError,
    failure: mapped.publicError.failure ?? taskWriteFailureFor(mapped.publicError.code),
    cause: mapped.diagnostic?.cause,
  };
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
      const plan = await planRepository.findByIdForIdentity(identityId, id);
      if (!plan || plan.deletedAt !== null) return error('NOT_FOUND', `TaskPlan ${id} not found`);
      edit(plan);
      await planRepository.save(plan);
      return ok(plan.toClientDTOAt(context));
    });
  } catch (caught) {
    return fail(mapTaskWriteErrorToResultError(caught, 'Failed to update task plan'));
  }
}
