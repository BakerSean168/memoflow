/**
 * Archive Task Template Service
 */

import { editTaskPlan, type TaskWriteTransactionRunner } from './task-write-support';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { UserTimeContextPort } from '@memoflow/time';

export class ArchiveTaskPlanUseCase {
  constructor(
    private readonly transactionRunner: TaskWriteTransactionRunner,
    private readonly userTimeContextPort: UserTimeContextPort,
  ) {}

  async execute(id: string, identityId: string): Promise<Result<TaskPlanClientDTO>> {
    return editTaskPlan(
      this.transactionRunner,
      this.userTimeContextPort,
      identityId,
      id,
      (plan) => {
        plan.archive();
      },
    );
  }
}
