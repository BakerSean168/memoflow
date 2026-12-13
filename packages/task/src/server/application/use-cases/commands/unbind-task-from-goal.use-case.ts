/**
 * Unbind Task From Goal
 *
 * 解除任务模板与目标的绑定
 */

import type { ITaskPlanRepository } from '../../../domain/repositories/i-task-plan-repository';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type { UserTimeContextPort } from '@memoflow/time';

export class UnbindTaskFromGoalUseCase {
  constructor(
    private readonly planRepository: ITaskPlanRepository,
    private readonly userTimeContextPort: UserTimeContextPort,
  ) {}

  async execute(planId: string, identityId: string): Promise<Result<TaskPlanClientDTO>> {
    const plan = await this.planRepository.findByIdForIdentity(identityId, planId);
    if (!plan) {
      return error('NOT_FOUND', `TaskPlan ${planId} not found`);
    }

    const timeContext = await this.userTimeContextPort.getUserTimeContext(identityId);
    plan.unbindFromGoal();
    // 与普通更新路径一致：成功的业务命令对计划只推进一次版本（issue #1360 发现 11）。
    plan.advanceVersion();
    await this.planRepository.save(plan);

    return ok(plan.toClientDTOAt(timeContext));
  }
}
