import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import { Goal, GoalRecord } from '../../../../domain';
import type { IGoalRepository } from '../../../../domain/repositories/i-goal-repository';
import type { IGoalRecordRepository } from '../../../../domain/repositories/i-goal-record-repository';
import { RemoveTaskGoalContributionUseCase } from '../remove-task-goal-contribution.use-case';
import { createInlineGoalWriteTransactionRunner } from '../goal-write-support';
import { InMemoryGoalReliableOperationAdapter } from '../../../../infrastructure/adapters/in-memory/in-memory-goal-reliable-operation.adapter';

function createGoalWithProgress() {
  const goal = Goal.create({
    identityId: 'identity-1' as never,
    name: 'Delivery goal',
    summary: null,
    start: null,
    reminderConfig: null,
  });
  const keyResult = goal.createAndAddKeyResult({
    title: 'Completed tasks',
    aggregationMethod: 'Sum',
    initialValue: 0,
    currentValue: 0,
    targetValue: 10,
    weight: 1,
    unit: 'tasks',
  });
  keyResult.recalculateProgress(3);
  return { goal, keyResult };
}

describe('RemoveTaskGoalContributionUseCase', () => {
  let goalRepository: ReturnType<typeof createMockRepo<IGoalRepository>>;
  let goalRecordRepository: ReturnType<typeof createMockRepo<IGoalRecordRepository>>;
  let useCase: RemoveTaskGoalContributionUseCase;

  beforeEach(() => {
    goalRepository = createMockRepo<IGoalRepository>({
      findByKeyResultIdForIdentity: vi.fn(),
      saveRootWithExpectedVersion: vi.fn().mockResolvedValue(undefined),
    });
    goalRecordRepository = createMockRepo<IGoalRecordRepository>({
      findBySource: vi.fn().mockResolvedValue(null),
      findByKeyResultId: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      saveRetraction: vi.fn().mockResolvedValue(undefined),
      updateKeyResultCurrentValueCache: vi.fn().mockResolvedValue(undefined),
    });
    useCase = new RemoveTaskGoalContributionUseCase(
      goalRepository,
      goalRecordRepository,
      createInlineGoalWriteTransactionRunner(
        { goalRepository, goalRecordRepository },
        new InMemoryGoalReliableOperationAdapter(),
      ),
    );
  });

  it.each(['TaskAutomatic', 'TaskUserMeasurement'] as const)(
    'removes %s by source and recalculates canonical Sum history',
    async (authorship) => {
      const { goal, keyResult } = createGoalWithProgress();
      const record = GoalRecord.create({
        keyResultId: keyResult.id as never,
        identityId: 'identity-1' as never,
        value: 3,
        authorship,
        source: { type: 'TASK_INSTANCE', id: 'task-occurrence-1' },
      });
      vi.mocked(goalRecordRepository.findBySource).mockResolvedValue(record);
      // Effective history excludes the tombstoned record (ADR-128).
      vi.mocked(goalRecordRepository.findByKeyResultId).mockResolvedValue([]);
      vi.mocked(goalRepository.findByKeyResultIdForIdentity).mockResolvedValue(goal);

      const result = await useCase.execute('identity-1', 'TASK_INSTANCE', 'task-occurrence-1', 3);

      expect(result).toBeOk();
      expect(record.isRetracted).toBe(true);
      expect(goalRecordRepository.delete).not.toHaveBeenCalled();
      expect(goalRecordRepository.saveRetraction).toHaveBeenCalledWith(
        expect.objectContaining({ sourceVersion: 3, sourceId: 'task-occurrence-1' }),
      );
      expect(goalRecordRepository.updateKeyResultCurrentValueCache).toHaveBeenCalledWith(
        'identity-1',
        keyResult.id,
        0,
      );
      expect(goalRepository.saveRootWithExpectedVersion).not.toHaveBeenCalled();
      expect(goal.version).toBe(1);
    },
  );

  it('writes the causal marker even when the contribution has not arrived yet', async () => {
    const result = await useCase.execute('identity-1', 'TASK_INSTANCE', 'task-occurrence-1', 3);

    expect(result).toBeOk();
    expect(goalRecordRepository.saveRetraction).toHaveBeenCalledWith(
      expect.objectContaining({ sourceVersion: 3 }),
    );
    expect(goalRecordRepository.delete).not.toHaveBeenCalled();
    expect(goalRepository.saveRootWithExpectedVersion).not.toHaveBeenCalled();
  });

  it('ignores a stale retraction older than the applied completion', async () => {
    const { goal, keyResult } = createGoalWithProgress();
    const record = GoalRecord.create({
      keyResultId: keyResult.id as never,
      identityId: 'identity-1' as never,
      value: 3,
      authorship: 'TaskAutomatic' as const,
      source: { type: 'TASK_INSTANCE', id: 'task-occurrence-1' },
      sourceVersion: 5,
    });
    vi.mocked(goalRecordRepository.findBySource).mockResolvedValue(record);
    vi.mocked(goalRepository.findByKeyResultIdForIdentity).mockResolvedValue(goal);

    const result = await useCase.execute('identity-1', 'TASK_INSTANCE', 'task-occurrence-1', 3);

    expect(result).toBeOk();
    expect(record.isRetracted).toBe(false);
    expect(goalRecordRepository.delete).not.toHaveBeenCalled();
  });
});
