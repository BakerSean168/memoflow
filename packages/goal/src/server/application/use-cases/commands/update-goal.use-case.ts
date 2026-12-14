/**
 * Update Goal Use Case
 *
 * 更新目标基本信息的应用服务
 * 遵循共享 Result<T> contract
 */

import { GoalLabelOwnershipError, GoalVersionConflictError } from '../../../domain';
import { GoalPolicy } from '../../../domain';
import type { UpdateGoalReq, UpdateGoalRes } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import { createGoalMutationReceipt } from './goal-mutation-receipt';
import { editKeyResultDefinitions, type GoalWriteTransactionRunner } from './goal-write-support';

/**
 * Update Goal Use Case
 */
export class UpdateGoalUseCase {
  constructor(
    private readonly goalPolicy: GoalPolicy,
    private readonly goalWriteTransactionRunner: GoalWriteTransactionRunner,
  ) {}

  async execute(
    id: string,
    identityId: string,
    input: UpdateGoalReq,
  ): Promise<Result<UpdateGoalRes>> {
    try {
      return await this.goalWriteTransactionRunner.run<Result<UpdateGoalRes>>(
        async ({ goalRepository, goalRecordRepository }) => {
          // 1. 查询目标（身份隔离）
          const goal = await goalRepository.findByIdForIdentity(identityId, id, {
            includeChildren: true,
          });
          if (!goal) {
            return error('NOT_FOUND', `Goal not found: ${id}`);
          }
          if (input.expectedVersion !== goal.version) {
            return error('CONFLICT', 'Goal has been modified by another client');
          }

          const existingKeyResultIds = new Set(
            goal.getAllKeyResults().map((keyResult) => String(keyResult.id)),
          );
          const desiredKeyResultIds = new Set<string>();
          if (input.keyResults !== undefined) {
            for (const keyResult of input.keyResults) {
              if (!('id' in keyResult)) continue;
              const id = String(keyResult.id);
              if (!existingKeyResultIds.has(id)) {
                return error('VALIDATION_ERROR', `Key result does not belong to goal: ${id}`);
              }
              if (desiredKeyResultIds.has(id)) {
                return error('VALIDATION_ERROR', `Duplicate key result: ${id}`);
              }
              desiredKeyResultIds.add(id);
            }
          }

          // 2. 领域策略校验
          this.goalPolicy.ensureGoalCanBeModified(goal);

          // 3. Update canonical Direction fields.
          goal.updateBasicInfo({
            name: input.name,
            summary: input.summary,
            description: input.description,
          });

          // 4. Update semantic planning time; boundary dates are derived only by consumers.
          if (input.start !== undefined || input.target !== undefined) {
            goal.updatePlanningTime({
              start: input.start !== undefined ? (input.start ?? null) : undefined,
              target: input.target !== undefined ? (input.target ?? null) : undefined,
            });
          }

          // 7. 更新提醒配置
          if (input.reminderConfig !== undefined) {
            goal.updateReminderConfig(input.reminderConfig ?? null);
          }

          // 8. Reconcile child entities in memory and persist the aggregate once. This makes
          // root and KR edits one optimistic-lock transaction instead of a sequence of writes.
          if (input.keyResults !== undefined) {
            const edits = input.keyResults
              .filter((keyResult) => 'id' in keyResult)
              .map((keyResult) => ({
                id: String(keyResult.id),
                changes: {
                  title: keyResult.title,
                  description: keyResult.description,
                  aggregationMethod: keyResult.calculationMethod,
                  initialValue: keyResult.initialValue,
                  targetValue: keyResult.targetValue,
                  target: keyResult.target ?? null,
                  unit: keyResult.unit ?? null,
                  weight: keyResult.weight,
                },
              }));
            await editKeyResultDefinitions(goal, identityId, goalRecordRepository, edits);
            for (const keyResult of input.keyResults) {
              if ('id' in keyResult) continue;
              goal.createAndAddKeyResult({
                title: keyResult.title,
                description: keyResult.description,
                aggregationMethod: keyResult.calculationMethod,
                initialValue: keyResult.initialValue,
                currentValue: keyResult.currentValue,
                targetValue: keyResult.targetValue,
                target: keyResult.target ?? null,
                unit: keyResult.unit,
                weight: keyResult.weight,
              });
            }

            for (const existingId of existingKeyResultIds) {
              if (!desiredKeyResultIds.has(existingId)) goal.removeKeyResult(existingId);
            }

            goal.reorderKeyResults(
              goal.getAllKeyResults().map((keyResult) => String(keyResult.id)),
            );
          }

          // 9. 持久化
          goal.advanceVersion();
          await goalRepository.saveRootWithExpectedVersion(goal, input.expectedVersion);
          if (input.labelIds !== undefined) {
            const labels = await goalRepository.replaceLabels(
              identityId,
              String(goal.id),
              input.labelIds,
            );
            goal.hydrateLabels(labels);
          }
          return ok(createGoalMutationReceipt(goal));
        },
      );
    } catch (cause) {
      if (cause instanceof GoalVersionConflictError) {
        return error('CONFLICT', cause.message);
      }
      if (cause instanceof GoalLabelOwnershipError) return error(cause.code, cause.message);
      throw cause;
    }
  }
}
