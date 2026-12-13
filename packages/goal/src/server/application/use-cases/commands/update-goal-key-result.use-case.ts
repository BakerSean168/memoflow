/**
 * Update Goal Key Result Use Case
 */

import {
  GoalVersionConflictError,
  KeyResultProgress,
  type IGoalRecordRepository,
  type IGoalRepository,
} from '../../../domain';
import { GoalPolicy } from '../../../domain';
import type { GoalMutationReceipt, GoalTimeframe } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import { createGoalMutationReceipt } from './goal-mutation-receipt';

export class UpdateGoalKeyResultUseCase {
  constructor(
    private readonly goalRepository: IGoalRepository,
    private readonly goalPolicy: GoalPolicy,
    private readonly goalRecordRepository: IGoalRecordRepository,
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
      currentValue?: number;
      targetValue?: number;
      unit?: string | null;
      expectedVersion: number;
    },
  ): Promise<Result<GoalMutationReceipt>> {
    const goal = await this.goalRepository.findByIdForIdentity(identityId, goalId, {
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

    // Aggregation-method change re-derives currentValue from the authoritative
    // record history in the same write; an explicit currentValue wins.
    let currentValue = updates.currentValue;
    if (
      currentValue === undefined &&
      updates.aggregationMethod !== undefined &&
      updates.aggregationMethod !== keyResult.progress.aggregationMethod
    ) {
      const history = await this.goalRecordRepository.findByKeyResultId(identityId, keyResultId, {
        orderBy: 'asc',
      });
      currentValue = KeyResultProgress.fromDTO({
        ...keyResult.progress,
        aggregationMethod: updates.aggregationMethod,
        ...(updates.initialValue !== undefined ? { initialValue: updates.initialValue } : {}),
        ...(updates.targetValue !== undefined ? { targetValue: updates.targetValue } : {}),
      }).recalculateFromHistory(history.map((record) => record.value)).currentValue;
    }

    goal.updateKeyResult(keyResultId, {
      title: updates.title,
      description: updates.description,
      weight: updates.weight,
      initialValue: updates.initialValue,
      target: updates.target,
      aggregationMethod: updates.aggregationMethod,
      currentValue,
      targetValue: updates.targetValue,
      unit: updates.unit,
    });

    goal.advanceVersion();
    try {
      await this.goalRepository.saveRootWithExpectedVersion(goal, updates.expectedVersion);
    } catch (cause) {
      if (cause instanceof GoalVersionConflictError) return error('CONFLICT', cause.message);
      throw cause;
    }

    return ok(createGoalMutationReceipt(goal, { keyResultIds: [keyResult.id] }));
  }
}
