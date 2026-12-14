/**
 * Activate Task Template Use Case
 *
 * Business flow:
 * 1. Mark the plan as active.
 * 2. Generate the next task occurrences immediately.
 * 3. Persist both plan state and generated occurrences in one write boundary.
 */

import type { ITaskPlanRepository } from '../../../domain/repositories/i-task-plan-repository';
import type { ITaskOccurrenceRepository } from '../../../domain/repositories/i-task-occurrence-repository';
import { TaskOccurrenceGenerationService } from '../../../domain/services/index';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error, fail } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import { hasFiniteRecurrence } from '../../../domain/services/task-pause-window';
import { reevaluateTaskPlanOutcome } from './task-plan-outcome-reevaluation';
import { createTimeFacade, type UserTimeContextPort } from '@memoflow/time';
import {
  mapTaskWriteErrorToResultError,
  type TaskWriteTransactionRunner,
} from './task-write-support';

/**
 * Activate Task Template Use Case
 */
export class ActivateTaskPlanUseCase {
  private readonly generationService: TaskOccurrenceGenerationService;
  private readonly logger = createLogger('ActivateTaskPlanUseCase');
  private readonly transactionRunner: TaskWriteTransactionRunner;

  constructor(
    private readonly planRepository: ITaskPlanRepository,
    private readonly occurrenceRepository: ITaskOccurrenceRepository,
    transactionRunner: TaskWriteTransactionRunner,
    private readonly userTimeContextPort: UserTimeContextPort,
  ) {
    if (!transactionRunner) {
      throw new Error(
        'TaskWriteTransactionRunner must be explicitly provided to ActivateTaskPlanUseCase',
      );
    }
    this.generationService = new TaskOccurrenceGenerationService();
    this.transactionRunner = transactionRunner;
  }

  async execute(
    id: string,
    identityId: string,
  ): Promise<Result<{ plan: TaskPlanClientDTO; occurrencesGenerated: number }>> {
    try {
      const timeContext = await this.userTimeContextPort.getUserTimeContext(identityId);
      return await this.transactionRunner.run(async ({ planRepository, occurrenceRepository }) => {
        const plan = await planRepository!.findByIdForIdentity(identityId, id);
        if (!plan) {
          return error('NOT_FOUND', `TaskPlan ${id} not found`);
        }

        plan.activate();
        const now = Date.now();
        const today = createTimeFacade({ context: timeContext }).calendar.toYmd(now);
        const pauses = hasFiniteRecurrence(plan.schedule)
          ? await planRepository!.findPauseWindows(identityId, id)
          : [];
        for (const pause of pauses) {
          if (pause.resume !== null) continue;
          pause.resume = today < pause.from ? pause.from : today;
          await planRepository!.savePauseWindow(identityId, id, pause);
        }

        // Existing occurrences are independent facts; pass them explicitly to materialization.
        const existingOccurrences = await occurrenceRepository.findByPlanId(
          id,
          identityId,
          'facts',
        );
        const occurrences = this.generationService.generateOccurrences(plan, timeContext, {
          fromDate: now,
          now,
          pauses,
          existingOccurrences,
        });
        let occurrencesGenerated = 0;

        if (occurrences.length > 0) {
          await occurrenceRepository.saveMany(occurrences);
          occurrencesGenerated = occurrences.length;
        }

        await planRepository!.save(plan);

        // The pause may cover the end of the schedule. Do not wait for
        // a future completion command that can no longer happen.
        const cause = existingOccurrences.find((row) => row.deletedAt === null);
        const changed =
          pauses.length &&
          cause &&
          (await reevaluateTaskPlanOutcome(
            { planRepository, occurrenceRepository },
            identityId,
            id,
            cause.id,
            timeContext,
          ));
        const effective = changed
          ? await planRepository!.findByIdForIdentity(identityId, id)
          : plan;
        return ok({
          plan: effective!.toClientDTOAt(timeContext),
          occurrencesGenerated,
        });
      });
    } catch (caughtError) {
      this.logger.error('Failed to activate task plan', { error: caughtError });
      return fail(mapTaskWriteErrorToResultError(caughtError, 'Failed to activate task plan'));
    }
  }
}
