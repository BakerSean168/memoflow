/**
 * Unbind Task From Goal
 *
 * 解除任务模板与目标的绑定
 */

import { editTaskPlan, type TaskWriteTransactionRunner } from './task-write-support';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { UserTimeContextPort } from '@memoflow/time';

export class UnbindTaskFromGoalUseCase {
  constructor(
    private readonly transactionRunner: TaskWriteTransactionRunner,
    private readonly userTimeContextPort: UserTimeContextPort,
  ) {}

  async execute(planId: string, identityId: string): Promise<Result<TaskPlanClientDTO>> {
    return editTaskPlan(
      this.transactionRunner,
      this.userTimeContextPort,
      identityId,
      planId,
      (plan) => {
        plan.unbindFromGoal();
        plan.advanceVersion();
      },
    );
  }
}
