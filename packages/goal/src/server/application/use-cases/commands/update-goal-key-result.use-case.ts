/**
 * Update Goal Key Result Use Case
 */

import { GoalVersionConflictError, GoalPolicy } from '../../../domain';
import { editKeyResultDefinitions, type GoalWriteTransactionRunner } from './goal-write-support';
import type { GoalMutationReceipt, GoalTimeframe } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import { createGoalMutationReceipt } from './goal-mutation-receipt';

export class UpdateGoalKeyResultUseCase {
  constructor(
    private readonly goalPolicy: GoalPolicy,
    private readonly goalWriteTransactionRunner: GoalWriteTransactionRunner,
  ) {}

  async execute(
    goalId: string,
    identityId: string,
    keyResultId: string,
    updates: {
      title?: string;
      description?: string | null;
      weight?: number;
      initialValue?: number;
      target?: GoalTimeframe | null;
      aggregationMethod?: import('@memoflow/goal-contracts').KeyResultCalculationMethod;
      targetValue?: number;
      unit?: string | null;
      expectedVersion: number;
    },
  ): Promise<Result<GoalMutationReceipt>> {
    try {
      return await this.goalWriteTransactionRunner.run<Result<GoalMutationReceipt>>(
        async ({ goalRepository, goalRecordRepository }) => {
          const goal = await goalRepository.findByIdForIdentity(identityId, goalId, {
            includeChildren: true,
          });
          if (!goal) {
            return error('NOT_FOUND', `Goal not found: ${goalId}`);
          }
          if (updates.expectedVersion !== goal.version) {
            return error('CONFLICT', 'Goal has been modified by another client');
          }

          this.goalPolicy.ensureGoalCanBeModified(goal);
          const keyResult = goal.keyResults.find((kr) => kr.id === keyResultId);
          if (!keyResult) {
            return error('NOT_FOUND', `KeyResult not found: ${keyResultId}`);
          }

          await editKeyResultDefinitions(goal, identityId, goalRecordRepository, [
            {
              id: keyResultId,
              changes: {
                title: updates.title,
                description: updates.description,
                weight: updates.weight,
                initialValue: updates.initialValue,
                target: updates.target,
                aggregationMethod: updates.aggregationMethod,
                targetValue: updates.targetValue,
                unit: updates.unit,
              },
            },
          ]);
          goal.advanceVersion();
          await goalRepository.saveRootWithExpectedVersion(goal, updates.expectedVersion);
          return ok(createGoalMutationReceipt(goal, { keyResultIds: [keyResult.id] }));
        },
      );
    } catch (cause) {
      if (cause instanceof GoalVersionConflictError) return error('CONFLICT', cause.message);
      throw cause;
    }
  }
}
