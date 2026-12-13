import type { Result } from '@memoflow/transport-contracts/result';
import { ok, fail } from '@memoflow/transport-contracts/result';
import type { UserTimeContextPort } from '@memoflow/time';
import {
  mapTaskWriteErrorToResultError,
  type TaskWriteTransactionRunner,
} from './task-write-support';
import { reevaluateTaskPlanOutcome } from './task-plan-outcome-reevaluation';

/** Persist the exception, retract its contribution and re-evaluate the plan
 * in one owner transaction. Notify reminder consumers only after commit. */
export class DeleteTaskOccurrenceUseCase {
  constructor(
    private readonly transactionRunner: TaskWriteTransactionRunner,
    private readonly time: UserTimeContextPort,
    private readonly onTaskDeleted?: (input: { identityId: string }) => Promise<void>,
  ) {}

  async execute(id: string, identityId: string): Promise<Result<void>> {
    try {
      const context = await this.time.getUserTimeContext(identityId);
      const deleted = await this.transactionRunner.run(async (repositories) => {
        const occurrence = await repositories.occurrenceRepository.findByIdForIdentity(
          identityId,
          id,
        );
        if (!occurrence) return false;
        occurrence.remove();
        await repositories.occurrenceRepository.save(occurrence);
        await reevaluateTaskPlanOutcome(
          repositories,
          identityId,
          occurrence.planId,
          occurrence.id,
          context,
        );
        return true;
      });
      if (deleted) await this.onTaskDeleted?.({ identityId });
      return ok(undefined);
    } catch (caught) {
      return fail(mapTaskWriteErrorToResultError(caught, 'Failed to remove task occurrence'));
    }
  }
}
