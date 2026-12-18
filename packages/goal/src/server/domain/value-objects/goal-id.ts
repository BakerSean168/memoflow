import { createIdType } from '@memoflow/utils/domain';

import type { GoalId as IGoalId } from '@memoflow/goal-contracts';

/**
 * GoalId 值对象
 * 用于强类型化目标 ID
 */
export const GoalId = createIdType<IGoalId>('IGoalId');
export type GoalId = IGoalId;
