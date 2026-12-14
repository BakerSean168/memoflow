import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import type { IGoalRepository } from '../../../../domain/repositories/i-goal-repository';
import { Goal, GoalLabelOwnershipError, GoalPolicy } from '../../../../domain';
import type { IGoalRecordRepository } from '../../../../domain';
import { createInlineGoalWriteTransactionRunner } from '../goal-write-support';
import { UpdateGoalKeyResultUseCase } from '../update-goal-key-result.use-case';
import { UpdateGoalUseCase } from '../update-goal.use-case';

// ============================================================
// Helpers
// ============================================================

function createTestGoal(name = 'Original Goal'): Goal {
  return Goal.create({
    identityId: 'test-identity-id' as any,
    name,
    summary: null,
    start: null,
    target: null,
    reminderConfig: null,
  });
}

describe('UpdateGoalUseCase', () => {
  let goalRepo: ReturnType<typeof createMockRepo<IGoalRepository>>;
  let useCase: UpdateGoalUseCase;
  let updateKr: UpdateGoalKeyResultUseCase;
  const history = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    goalRepo = createMockRepo<IGoalRepository>({
      findByIdForIdentity: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
      saveRootWithExpectedVersion: vi.fn().mockResolvedValue(undefined),
    });
    history.mockReset().mockResolvedValue(new Map());
    const runner = createInlineGoalWriteTransactionRunner(
      {
        goalRepository: goalRepo,
        goalRecordRepository: createMockRepo<IGoalRecordRepository>({
          findByKeyResultIds: history,
        }),
      },
      {} as never,
    );
    useCase = new UpdateGoalUseCase(new GoalPolicy(), runner);
    updateKr = new UpdateGoalKeyResultUseCase(new GoalPolicy(), runner);
  });

  it('should return NOT_FOUND when goal does not exist', async () => {
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(null);

    const result = await useCase.execute('non-existent', 'identity-1', {
      name: 'Updated',
      expectedVersion: 1,
    });

    expect(result).toBeErrorWithCode('NOT_FOUND');
    expect(goalRepo.saveRootWithExpectedVersion).not.toHaveBeenCalled();
  });

  it('should update the goal name', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    const result = await useCase.execute(goal.id, 'identity-1', {
      name: 'Updated Title',
      expectedVersion: 1,
    });

    expect(result).toBeOk();
    expect(goal.name).toBe('Updated Title');
    expect(goalRepo.saveRootWithExpectedVersion).toHaveBeenCalledTimes(1);
    if (result.ok) {
      expect(result.data).toEqual(
        expect.objectContaining({
          goalId: goal.id,
          goalVersion: 2,
          affectedEntityIds: expect.objectContaining({ goalIds: [goal.id] }),
          readModel: expect.objectContaining({ id: goal.id, name: 'Updated Title', version: 2 }),
        }),
      );
    }
  });

  it('replaces shared labels while preserving Goal business state', async () => {
    const goal = createTestGoal();
    const labels = [
      {
        id: 'label-ai',
        identityId: 'identity-1',
        name: '#AI',
        normalizedName: '#ai',
        color: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);
    vi.mocked(goalRepo.replaceLabels).mockResolvedValue(labels);

    const result = await useCase.execute(goal.id, 'identity-1', {
      labelIds: ['label-ai'],
      expectedVersion: 1,
    });

    expect(result).toBeOk();
    expect(goalRepo.replaceLabels).toHaveBeenCalledWith('identity-1', String(goal.id), [
      'label-ai',
    ]);
    expect(result.ok && result.data.readModel.labels).toEqual(labels);
  });

  it('maps typed foreign-label ownership failures to VALIDATION_ERROR', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);
    vi.mocked(goalRepo.replaceLabels).mockRejectedValue(new GoalLabelOwnershipError());

    const result = await useCase.execute(goal.id, 'identity-1', {
      labelIds: ['foreign-label'],
      expectedVersion: 1,
    });

    expect(result).toBeErrorWithCode('VALIDATION_ERROR');
  });

  it.each(['whole goal', 'individual KR'])(
    'rebuilds Sum → Average from facts in the %s edit and receipt',
    async (entry) => {
      const goal = createTestGoal();
      const kr = goal.createAndAddKeyResult({
        title: 'KR',
        aggregationMethod: 'Sum',
        targetValue: 20,
        weight: 3,
      });
      goal.updateKeyResultProgress(kr.id, 30);
      vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);
      history.mockResolvedValue(new Map([[kr.id, [{ value: 10 }, { value: 20 }]]]));
      const result =
        entry === 'whole goal'
          ? await useCase.execute(goal.id, 'identity-1', {
              expectedVersion: 1,
              keyResults: [
                {
                  id: kr.id,
                  title: 'KR',
                  calculationMethod: 'Average',
                  initialValue: 0,
                  targetValue: 20,
                  weight: 3,
                },
              ],
            })
          : await updateKr.execute(goal.id, 'identity-1', kr.id, {
              expectedVersion: 1,
              aggregationMethod: 'Average',
            });
      expect(result).toBeOk();
      expect(history).toHaveBeenCalledExactlyOnceWith('identity-1', [kr.id], { orderBy: 'asc' });
      expect(kr.progress).toMatchObject({
        aggregationMethod: 'Average',
        currentValue: 15,
        trackingBaseValue: 0,
      });
      if (result.ok)
        expect(result.data.readModel.keyResults?.[0]).toMatchObject({
          progress: { currentValue: 15 },
          progressPercentage: 75,
          isCompleted: false,
        });
      expect(goalRepo.saveRootWithExpectedVersion).toHaveBeenCalledExactlyOnceWith(goal, 1);
    },
  );

  it('requires history on method changes and distinguishes an empty history from a missing read', async () => {
    const goal = createTestGoal();
    const kr = goal.createAndAddKeyResult({
      title: 'KR',
      currentValue: 7,
      targetValue: 100,
      weight: 3,
    });
    goal.updateKeyResultProgress(kr.id, 30);
    expect(() => goal.updateKeyResult(kr.id, { aggregationMethod: 'Last' })).toThrow(
      'requires record history',
    );
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);
    expect(
      await updateKr.execute(goal.id, 'identity-1', kr.id, {
        expectedVersion: 1,
        aggregationMethod: 'Last',
        initialValue: 3,
      }),
    ).toBeOk();
    expect(kr.progress).toMatchObject({ initialValue: 3, currentValue: 7, trackingBaseValue: 7 });
    expect(
      await updateKr.execute(goal.id, 'identity-1', kr.id, {
        expectedVersion: 2,
        title: 'Renamed',
      }),
    ).toBeOk();
    expect(history).toHaveBeenCalledOnce();
  });

  it('reconciles root and key-result edits in one aggregate save', async () => {
    const goal = createTestGoal();
    const existing = goal.createAndAddKeyResult({
      title: 'Old KR',
      aggregationMethod: 'Sum',
      targetValue: 10,
      weight: 1,
    });
    goal.advanceVersion();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    history.mockResolvedValue(new Map([[existing.id, [{ value: 15 }, { value: 25 }]]]));
    const result = await useCase.execute(goal.id, 'identity-1', {
      expectedVersion: 2,
      name: 'Updated goal and KRs',
      keyResults: [
        {
          id: existing.id,
          title: 'Updated KR',
          calculationMethod: 'Last',
          initialValue: 0,
          targetValue: 100,
          weight: 3,
        },
        {
          title: 'New KR',
          calculationMethod: 'Last',
          targetValue: 1,
          weight: 2,
        },
      ],
    });

    expect(result).toBeOk();
    expect(goal.name).toBe('Updated goal and KRs');
    expect(goal.getAllKeyResults()).toHaveLength(2);
    expect(goal.getKeyResult(String(existing.id))?.title).toBe('Updated KR');
    expect(goal.getKeyResult(String(existing.id))?.progress).toMatchObject({
      initialValue: 0,
      currentValue: 25,
      targetValue: 100,
      trackingBaseValue: 0,
      aggregationMethod: 'Last',
    });
    expect(goalRepo.saveRootWithExpectedVersion).toHaveBeenCalledOnce();
    expect(goalRepo.saveRootWithExpectedVersion).toHaveBeenCalledWith(goal, 2);
  });

  it('rejects a foreign key-result ID before saving any aggregate changes', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    const result = await useCase.execute(goal.id, 'identity-1', {
      expectedVersion: 1,
      keyResults: [
        {
          id: 'foreign-kr' as any,
          title: 'Foreign',
          calculationMethod: 'Sum',
          targetValue: 10,
          weight: 1,
        },
      ],
    });

    expect(result).toBeErrorWithCode('VALIDATION_ERROR');
    expect(goalRepo.saveRootWithExpectedVersion).not.toHaveBeenCalled();
  });

  it('updates semantic start and target timeframes without collapsing precision', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);
    const start = { kind: 'quarter' as const, year: 2026, quarter: 3 as const };
    const target = { kind: 'quarter' as const, year: 2026, quarter: 4 as const };

    const result = await useCase.execute(goal.id, 'identity-1', {
      start,
      target,
      expectedVersion: 1,
    });

    expect(result).toBeOk();
    expect(goal.start).toEqual(start);
    expect(goal.target).toEqual(target);
  });

  it('should throw when goal is archived', async () => {
    const goal = createTestGoal();
    goal.activate();
    goal.markAsCompleted();
    goal.archive();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    await expect(
      useCase.execute(goal.id, 'identity-1', { name: 'Should fail', expectedVersion: 1 }),
    ).rejects.toThrow();
  });

  it('returns a conflict without writing for a stale expected version', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    const result = await useCase.execute(goal.id, 'identity-1', {
      name: 'New Name',
      expectedVersion: goal.version + 1,
    });

    expect(result).toBeErrorWithCode('CONFLICT');
    expect(goalRepo.saveRootWithExpectedVersion).not.toHaveBeenCalled();
  });

  it('should save the goal after update with its expected version', async () => {
    const goal = createTestGoal();
    vi.mocked(goalRepo.findByIdForIdentity).mockResolvedValue(goal);

    await useCase.execute(goal.id, 'identity-1', { name: 'New Name', expectedVersion: 1 });

    expect(goalRepo.saveRootWithExpectedVersion).toHaveBeenCalledWith(goal, 1);
    expect(goal.version).toBe(2);
  });
});
