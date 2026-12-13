import { describe, expect, it, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import {
  TaskPlanCompletionPolicy,
  TaskPlanOutcome,
  TaskPlanStatus,
} from '@memoflow/task-contracts';
import type { ITaskOccurrenceRepository } from '../../../../domain/repositories/i-task-occurrence-repository';
import type { ITaskPlanRepository } from '../../../../domain/repositories/i-task-plan-repository';
import {
  aLoadedTaskPlan,
  aTaskOccurrence,
  TASK_TEST_OCCURRENCE_PROJECTION,
} from '../../../../../testing';
import { MarkTaskOccurrenceMissedUseCase } from '../mark-task-occurrence-missed.use-case';
import { CompleteTaskOccurrenceUseCase } from '../complete-task-occurrence.use-case';
import { createInlineTaskWriteTransactionRunner } from '../task-write-support';

describe('Task plan outcome transaction integration (TASK-2202)', () => {
  it.each(Object.values(TaskPlanCompletionPolicy))(
    'resolved Missed -> Failed, then correction -> Succeeded regardless of compatibility policy: %s',
    async (completionPolicy) => {
      const plan = aLoadedTaskPlan({
        completionPolicy,
      });
      const occurrence = await aTaskOccurrence({
        planId: plan.id,
        identityId: plan.identityId,
      });

      const version = plan.version;
      const planRepository = createMockRepo<ITaskPlanRepository>({
        findByIdForIdentity: vi.fn().mockResolvedValue(plan),
        save: vi.fn().mockResolvedValue(undefined),
        saveOutcomeProjection: vi.fn().mockResolvedValue(undefined),
      });
      const occurrenceRepository = createMockRepo<ITaskOccurrenceRepository>({
        findByIdForIdentity: vi.fn().mockResolvedValue(occurrence),
        findByPlanId: vi.fn().mockResolvedValue([occurrence]),
        save: vi.fn().mockResolvedValue(undefined),
      });
      const runner = createInlineTaskWriteTransactionRunner({
        planRepository,
        occurrenceRepository,
      });

      const missed = await new MarkTaskOccurrenceMissedUseCase(
        occurrenceRepository,
        runner,
        TASK_TEST_OCCURRENCE_PROJECTION,
      ).execute(occurrence.id, occurrence.identityId, { reason: 'day not completed' });
      expect(missed).toBeOk();
      expect(plan.outcome).toBe(TaskPlanOutcome.Failed);
      expect(plan.status).toBe(TaskPlanStatus.Closed);
      expect(planRepository.saveOutcomeProjection).toHaveBeenCalledWith(plan);
      expect(planRepository.save).not.toHaveBeenCalled();
      expect(plan.version).toBe(version);

      vi.mocked(planRepository.saveOutcomeProjection).mockClear();
      const corrected = await new CompleteTaskOccurrenceUseCase(
        occurrenceRepository,
        planRepository,
        runner,
        TASK_TEST_OCCURRENCE_PROJECTION,
      ).execute(occurrence.id, occurrence.identityId);

      expect(corrected).toBeOk();
      expect(plan.outcome).toBe(TaskPlanOutcome.Succeeded);
      expect(plan.status).toBe(TaskPlanStatus.Closed);
      expect(planRepository.saveOutcomeProjection).toHaveBeenCalledWith(plan);
      expect(planRepository.save).not.toHaveBeenCalled();
      expect(plan.version).toBe(version);
    },
  );
});
