import type { GoalApplicationPort } from '@memoflow/goal';
import { BusinessCapabilityError } from './business-capability-catalog';

/** Captures the host identity and selection; callers cannot substitute another identity. */
export function createGoalCapabilityFacade(
  port: Pick<GoalApplicationPort, 'getGoal'>,
  identityId: string,
  selectedGoalIds: ReadonlySet<string>,
) {
  return Object.freeze({
    async readSelected(id: string): ReturnType<GoalApplicationPort['getGoal']> {
      if (typeof id !== 'string' || !id)
        throw new BusinessCapabilityError('INVALID_INPUT', 'goal id');
      if (!selectedGoalIds.has(id))
        throw new BusinessCapabilityError('NOT_AUTHORIZED', 'Goal is not selected');
      return port.getGoal(id, identityId);
    },
  });
}
