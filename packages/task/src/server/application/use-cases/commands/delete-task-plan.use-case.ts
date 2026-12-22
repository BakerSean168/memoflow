/**
 * Delete Task Template Use Case
 *
 * Removes the plan and clears its generated occurrences in one write boundary.
 */

import type { ITaskPlanRepository } from '../../../domain/repositories/i-task-plan-repository';
import type { ITaskOccurrenceRepository } from '../../../domain/repositories/i-task-occurrence-repository';
import type { Result } from '@memoflow/transport-contracts/result';
import { error, fail, ok } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import {
  mapTaskWriteErrorToResultError,
  type TaskWriteTransactionRunner,
} from './task-write-support';

/**
 * Delete Task Template Use Case
 */
export class DeleteTaskPlanUseCase {
  private readonly logger = createLogger('DeleteTaskPlanUseCase');
  private readonly transactionRunner: TaskWriteTransactionRunner;

  constructor(
    private readonly planRepository: ITaskPlanRepository,
    private readonly occurrenceRepository: ITaskOccurrenceRepository,
    transactionRunner: TaskWriteTransactionRunner,
    private readonly onTaskDeleted?: (input: { identityId: string }) => Promise<void>,
  ) {
    if (!transactionRunner) {
      throw new Error(
        'TaskWriteTransactionRunner must be explicitly provided to DeleteTaskPlanUseCase',
      );
    }
    this.transactionRunner = transactionRunner;
  }

  async execute(
    id: string,
    identityId: string,
    soft = false,
    expectedVersion?: number,
  ): Promise<Result<void>> {
    try {
      let deleted = false;
      const result = await this.transactionRunner.run(
        async ({ planRepository, occurrenceRepository }) => {
          const plan = await planRepository!.findByIdForIdentity(identityId, id);
          // A caller that read a version before approval must fail closed when the
          // plan was concurrently tombstoned or removed: never touch occurrences.
          if (expectedVersion !== undefined) {
            if (!plan || plan.deletedAt !== null)
              return error('NOT_FOUND', `TaskPlan ${id} not found`);
            if (plan.version !== expectedVersion)
              return error('CONFLICT', `TaskPlan ${id} version conflict`);
          }
          if (!plan) {
            // Idempotent delete: if the plan is already gone, treat it as success.
            return ok(undefined);
          }

          plan.softDelete();
          await planRepository!.save(plan);
          await occurrenceRepository.deleteByPlanId(id, identityId);

          if (!soft) {
            await planRepository!.delete(identityId, id);
          }

          deleted = true;
          return ok(undefined);
        },
      );
      if (result.ok && deleted) await this.onTaskDeleted?.({ identityId });
      return result;
    } catch (caughtError) {
      this.logger.error('Failed to delete task plan', { error: caughtError });
      return fail(mapTaskWriteErrorToResultError(caughtError, 'Failed to delete task plan'));
    }
  }
}
