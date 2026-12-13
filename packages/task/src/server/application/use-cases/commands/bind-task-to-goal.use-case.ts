/**
 * Bind Task To Goal
 *
 * 将任务模板绑定至目标
 */

import { validateTaskGoalProgress } from './task-goal-progress-validation';
import type { TaskGoalMeasurementReadPort } from '../../ports';
import { TaskGoalBinding } from '../../../domain/value-objects/task-goal-binding';
import { editTaskPlan, type TaskWriteTransactionRunner } from './task-write-support';
import type { TaskPlanClientDTO, BindToGoalReq } from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { UserTimeContextPort } from '@memoflow/time';

export class BindTaskToGoalUseCase {
  constructor(
    private readonly transactionRunner: TaskWriteTransactionRunner,
    private readonly userTimeContextPort: UserTimeContextPort,
    private readonly goalReadPort?: TaskGoalMeasurementReadPort,
  ) {}

  async execute(
    planId: string,
    identityId: string,
    request: BindToGoalReq,
  ): Promise<Result<TaskPlanClientDTO>> {
    const invalidProgress = await validateTaskGoalProgress(identityId, request, this.goalReadPort);
    if (invalidProgress) return invalidProgress;
    const binding = TaskGoalBinding.create(request);
    return editTaskPlan(
      this.transactionRunner,
      this.userTimeContextPort,
      identityId,
      planId,
      (plan) => {
        plan.bindToGoal(request.goalId, request.keyResultId, binding.progressRule);
        plan.advanceVersion();
      },
    );
  }
}
