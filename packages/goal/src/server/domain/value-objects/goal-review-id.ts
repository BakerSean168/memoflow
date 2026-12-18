import { createIdType } from '@memoflow/utils/domain';

import type { GoalReviewId as IGoalReviewId } from '@memoflow/goal-contracts';

/**
 * GoalReviewId 值对象
 * 用于强类型化目标复盘 ID
 */
export const GoalReviewId = createIdType<IGoalReviewId>('IGoalReviewId');
export type GoalReviewId = IGoalReviewId;
