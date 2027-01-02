import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import type { ITaskPlanRepository } from '../../../../domain/repositories/i-task-plan-repository';
import type { ITaskOccurrenceRepository } from '../../../../domain/repositories/i-task-occurrence-repository';
import {
  aLoadedTaskPlan,
  TASK_TEST_OCCURRENCE_PROJECTION,
  TASK_TEST_TIME_CONTEXT,
} from '../../../../../testing';
import { TaskPlanStatus } from '@memoflow/task-contracts';
import { InvalidTaskPlanStateError } from '../../../../domain/value-objects/task-errors';
import { GenerateTaskOccurrencesUseCase } from '../generate-task-occurrences.use-case';
import { MarkTaskOccurrenceMissedUseCase } from '../mark-task-occurrence-missed.use-case';
import { createInlineTaskWriteTransactionRunner } from '../task-write-support';

const userTimeContextPort = {
  getUserTimeContext: vi.fn().mockResolvedValue(TASK_TEST_TIME_CONTEXT),
};

const mockGenerateOccurrences = vi.fn();
vi.mock('../../../../domain/services', () => {
  return {
    TaskOccurrenceGenerationService: class {
      generateOccurrences = mockGenerateOccurrences;
    },
  };
});

describe('Instance maintenance use-cases', () => {
  let templateRepo: ReturnType<typeof createMockRepo<ITaskPlanRepository>>;
  let instanceRepo: ReturnType<typeof createMockRepo<ITaskOccurrenceRepository>>;

  const createGenerateUseCase = () =>
    new GenerateTaskOccurrencesUseCase(
      templateRepo,
      instanceRepo,
      createInlineTaskWriteTransactionRunner({
        planRepository: templateRepo,
        occurrenceRepository: instanceRepo,
      }),
      userTimeContextPort,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    templateRepo = createMockRepo<ITaskPlanRepository>({
      findByIdForIdentity: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
    });

    instanceRepo = createMockRepo<ITaskOccurrenceRepository>({
      findByIdentityId: vi.fn().mockResolvedValue([]),
      findByPlanId: vi.fn().mockResolvedValue([]),
      saveMany: vi.fn().mockResolvedValue(undefined),
    });
  });

  describe('MarkTaskOccurrenceMissedUseCase', () => {
    it('persists Missed only after an explicit command', async () => {
      const occurrence = {
        canMarkMissed: vi.fn().mockReturnValue(true),
        markMissed: vi.fn(),
        toClientDTOAt: vi.fn().mockReturnValue({ id: 'i-1', status: 'Missed' }),
      } as any;
      vi.mocked(instanceRepo.findByIdForIdentity).mockResolvedValue(occurrence);
      vi.mocked(instanceRepo.save).mockResolvedValue(undefined);

      const result = await new MarkTaskOccurrenceMissedUseCase(
        instanceRepo,
        createInlineTaskWriteTransactionRunner({
          planRepository: createMockRepo<ITaskPlanRepository>({
            findByIdForIdentity: vi.fn().mockResolvedValue(null),
          }),
          occurrenceRepository: instanceRepo,
        }),
        TASK_TEST_OCCURRENCE_PROJECTION,
      ).execute('i-1', 'identity-1', { reason: 'No completion evidence' });

      expect(occurrence.markMissed).toHaveBeenCalledWith('No completion evidence');
      expect(instanceRepo.save).toHaveBeenCalledWith(occurrence);
      expect(result).toBeOkWith({ occurrence: { id: 'i-1', status: 'Missed' } } as any);
    });
  });

  describe('GenerateTaskOccurrencesUseCase', () => {
    it('throws an error if transactionRunner is missing', () => {
      expect(
        () => new GenerateTaskOccurrencesUseCase(templateRepo, instanceRepo, undefined as any),
      ).toThrow(
        'TaskWriteTransactionRunner must be explicitly provided to GenerateTaskOccurrencesUseCase',
      );
    });

    it('returns NOT_FOUND when plan does not exist', async () => {
      vi.mocked(templateRepo.findByIdForIdentity).mockResolvedValue(null);
      const useCase = createGenerateUseCase();

      const result = await useCase.execute('tpl-404', 'identity-1', {
        fromDate: 0,
        toDate: Date.now(),
      });

      expect(result).toBeErrorWithCode('NOT_FOUND');
      expect(mockGenerateOccurrences).not.toHaveBeenCalled();
      expect(instanceRepo.saveMany).not.toHaveBeenCalled();
      expect(templateRepo.save).not.toHaveBeenCalled();
    });

    it('returns empty list without persisting when generator yields none', async () => {
      const plan = { id: 'tpl-1' } as any;
      vi.mocked(templateRepo.findByIdForIdentity).mockResolvedValue(plan);
      mockGenerateOccurrences.mockReturnValue([]);
      const useCase = createGenerateUseCase();

      const result = await useCase.execute('tpl-1', 'identity-1', {
        fromDate: 1,
        toDate: 2,
      });

      expect(result).toBeOkWith([] as any);
      expect(mockGenerateOccurrences).toHaveBeenCalledWith(plan, TASK_TEST_TIME_CONTEXT, {
        targetDate: 2,
        fromDate: 1,
        existingOccurrences: [],
      });
      expect(instanceRepo.saveMany).not.toHaveBeenCalled();
      expect(templateRepo.save).not.toHaveBeenCalled();
    });

    it('persists generated occurrences and returns DTO list', async () => {
      const plan = { id: 'tpl-1' } as any;
      const generated = [
        { toClientDTOAt: vi.fn().mockReturnValue({ id: 'i-1' }) },
        { toClientDTOAt: vi.fn().mockReturnValue({ id: 'i-2' }) },
      ];
      vi.mocked(templateRepo.findByIdForIdentity).mockResolvedValue(plan);
      mockGenerateOccurrences.mockReturnValue(generated as any);
      const useCase = createGenerateUseCase();

      const result = await useCase.execute('tpl-1', 'identity-1', {
        fromDate: 10,
        toDate: 20,
      });

      expect(result).toBeOkWith([{ id: 'i-1' }, { id: 'i-2' }] as any);
      expect(instanceRepo.saveMany).toHaveBeenCalledWith(generated);
      // 计划无变更：只发布补事件，不重写计划行（issue #1360 发现 06）。
      expect(templateRepo.publishPendingEvents).toHaveBeenCalledWith(plan);
      expect(templateRepo.save).not.toHaveBeenCalled();
    });

    it('preserves the domain code when the plan cannot generate occurrences in its current state', async () => {
      const plan = aLoadedTaskPlan({ status: TaskPlanStatus.Paused });
      vi.mocked(templateRepo.findByIdForIdentity).mockResolvedValue(plan);
      mockGenerateOccurrences.mockImplementation(() => {
        throw new InvalidTaskPlanStateError('Can only generate occurrences for active plans');
      });
      const useCase = createGenerateUseCase();

      const result = await useCase.execute(plan.id, plan.identityId, {
        fromDate: 10,
        toDate: 20,
      });

      expect(result).toBeErrorWithCode('invalid_task_plan_state');
      if (!result.ok) expect(result.error.failure?.category).toBe('conflict');
      expect(instanceRepo.saveMany).not.toHaveBeenCalled();
    });

    it('returns INTERNAL_ERROR when event publication fails after generating occurrences', async () => {
      const plan = aLoadedTaskPlan();
      const generated = [{ toClientDTOAt: vi.fn().mockReturnValue({ id: 'i-1' }) }];
      vi.mocked(templateRepo.findByIdForIdentity).mockResolvedValue(plan);
      mockGenerateOccurrences.mockReturnValue(generated as any);
      vi.mocked(templateRepo.publishPendingEvents).mockRejectedValue(new Error('publish failed'));
      const useCase = createGenerateUseCase();

      const result = await useCase.execute(plan.id, plan.identityId, {
        fromDate: 10,
        toDate: 20,
      });

      expect(result).toBeErrorWithCode('INTERNAL_ERROR');
    });
  });
});
