import { describe, expect, it, vi } from 'vitest';
import { GoalStatus } from '@memoflow/goal-contracts';
import { createMockRepo } from '@memoflow/test-utils';
import type { IGoalRepository } from '../../../../domain';
import { GetGoalHomeSummaryUseCase } from '../get-goal-home-summary.use-case';

function keyResultMock(
  index: number,
  overrides: Partial<{
    id: string;
    title: string;
    sortOrder: number;
    currentValue: number;
    targetValue: number;
  }> = {},
) {
  return {
    id: overrides.id ?? `kr-${index}`,
    title: overrides.title ?? `KR ${index}`,
    sortOrder: overrides.sortOrder ?? index,
    progress: {
      initialValue: 0,
      currentValue: overrides.currentValue ?? 0,
      targetValue: overrides.targetValue ?? 100,
      trackingBaseValue: 0,
      aggregationMethod: 'Sum',
      unit: '%',
    },
  };
}

function goal(
  overrides: Partial<{
    id: string;
    name: string;
    progress: number;
    status: (typeof GoalStatus)[keyof typeof GoalStatus];
    updatedAt: number;
    keyResultCount: number;
    keyResults: ReturnType<typeof keyResultMock>[];
  }> = {},
) {
  return {
    id: overrides.id ?? 'goal-1',
    name: overrides.name ?? 'Goal',
    progress: overrides.progress ?? 50,
    status: overrides.status ?? GoalStatus.InProgress,
    target: null,
    updatedAt: overrides.updatedAt ?? 1,
    keyResults:
      overrides.keyResults ??
      Array.from({ length: overrides.keyResultCount ?? 2 }, (_, index) => keyResultMock(index + 1)),
  } as never;
}

describe('GetGoalHomeSummaryUseCase', () => {
  it('loads the owner active view with children and returns newest five plus total active count', async () => {
    const findByIdentityId = vi.fn().mockResolvedValue([
      goal({ id: 'g1', updatedAt: 1, progress: Number.NaN }),
      goal({ id: 'g2', updatedAt: 6, progress: 99.6 }),
      goal({ id: 'g3', updatedAt: 5, progress: 40.4 }),
      goal({ id: 'g4', updatedAt: 4, progress: -5 }),
      goal({ id: 'g5', updatedAt: 3, progress: 120 }),
      goal({
        id: 'g6',
        updatedAt: 2,
        progress: 20,
        keyResults: [
          keyResultMock(1, { title: 'Done KR', currentValue: 100, targetValue: 100 }),
          keyResultMock(2, { title: 'Active KR', currentValue: 40, targetValue: 100 }),
          keyResultMock(3, { title: 'Third KR', currentValue: 10, targetValue: 100 }),
          keyResultMock(4, { title: 'Fourth KR', currentValue: 0, targetValue: 100 }),
        ],
      }),
    ]);
    const useCase = new GetGoalHomeSummaryUseCase(
      createMockRepo<IGoalRepository>({ findByIdentityId }),
    );

    const result = await useCase.execute('identity-1');

    expect(findByIdentityId).toHaveBeenCalledWith('identity-1', {
      includeChildren: true,
      systemView: 'active',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.activeCount).toBe(6);
    expect(result.data.goals.map((item) => item.id)).toEqual(['g2', 'g3', 'g4', 'g5', 'g6']);
    expect(result.data.goals.map((item) => item.progress)).toEqual([100, 40, 0, 100, 20]);
    const lastGoal = result.data.goals.at(-1);
    expect(lastGoal?.keyResultCount).toBe(4);
    expect(lastGoal?.completedKeyResultCount).toBe(1);
    expect(lastGoal?.keyResults).toEqual([
      { id: 'kr-1', title: 'Done KR', progress: 100, isCompleted: true },
      { id: 'kr-2', title: 'Active KR', progress: 40, isCompleted: false },
      { id: 'kr-3', title: 'Third KR', progress: 10, isCompleted: false },
      { id: 'kr-4', title: 'Fourth KR', progress: 0, isCompleted: false },
    ]);
  });

  it('returns an empty summary when no active goals exist', async () => {
    const useCase = new GetGoalHomeSummaryUseCase(
      createMockRepo<IGoalRepository>({ findByIdentityId: vi.fn().mockResolvedValue([]) }),
    );
    const result = await useCase.execute('identity-1');
    expect(result).toEqual({ ok: true, data: { activeCount: 0, goals: [] } });
  });

  it('uses goal id as a deterministic tie-breaker for equal update times', async () => {
    const findByIdentityId = vi
      .fn()
      .mockResolvedValue([
        goal({ id: 'goal-b', updatedAt: 10 }),
        goal({ id: 'goal-a', updatedAt: 10 }),
      ]);
    const useCase = new GetGoalHomeSummaryUseCase(
      createMockRepo<IGoalRepository>({ findByIdentityId }),
    );

    const result = await useCase.execute('identity-1');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.goals.map((item) => item.id)).toEqual(['goal-a', 'goal-b']);
  });
});
