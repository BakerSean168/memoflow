/** Goal-owned Home progress read model. */
import type { GoalHomeProgressSummary } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok } from '@memoflow/transport-contracts/result';
import { calculateKeyResultProgress, type IGoalRepository } from '../../../domain';

const HOME_GOAL_LIMIT = 5;
const HOME_KEY_RESULT_LIMIT = 8;

function normalizePercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export class GetGoalHomeSummaryUseCase {
  constructor(private readonly goalRepository: IGoalRepository) {}

  async execute(identityId: string): Promise<Result<GoalHomeProgressSummary>> {
    const activeGoals = await this.goalRepository.findByIdentityId(identityId, {
      includeChildren: true,
      systemView: 'active',
    });

    const ordered = activeGoals.slice().sort((left, right) => {
      const updatedAtDelta = Number(right.updatedAt) - Number(left.updatedAt);
      if (updatedAtDelta !== 0) return updatedAtDelta;

      const leftId = String(left.id);
      const rightId = String(right.id);
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });

    return ok({
      activeCount: activeGoals.length,
      goals: ordered.slice(0, HOME_GOAL_LIMIT).map((goal) => {
        const sortedKeyResults = goal.keyResults
          .slice()
          .sort(
            (left, right) =>
              left.sortOrder - right.sortOrder || String(left.id).localeCompare(String(right.id)),
          );
        const computedKeyResults = sortedKeyResults.map((kr) => {
          const calc = calculateKeyResultProgress(kr.progress);
          return {
            id: kr.id,
            title: kr.title,
            progress: normalizePercentage(calc.percentage),
            isCompleted: calc.isCompleted,
          };
        });
        return {
          id: goal.id,
          name: goal.name,
          progress: normalizePercentage(goal.progress),
          status: goal.status,
          target: goal.target,
          keyResultCount: computedKeyResults.length,
          completedKeyResultCount: computedKeyResults.filter((kr) => kr.isCompleted).length,
          keyResults: computedKeyResults.slice(0, HOME_KEY_RESULT_LIMIT),
        };
      }),
    });
  }
}
