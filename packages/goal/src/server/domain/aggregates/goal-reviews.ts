import type {
  GoalEventMap,
  GoalReviewServerDTO,
  GoalReviewSystemContext,
} from '@memoflow/goal-contracts';
import { GoalReview } from '../entities/goal-review';
import { GoalReviewNotFoundError } from '../value-objects';
import type { GoalController } from './goal-state';
import { ensureNotDeleted } from './goal-helpers';

export function restoreReview(
  goal: GoalController,
  state: import('../entities/goal-review').GoalReviewState,
): GoalReview {
  ensureNotDeleted(goal);
  if (String(state.goalId) !== String(goal.id)) throw new Error('Review belongs to another Goal');
  const review = GoalReview.load(state);
  goal._props.goalReviews.push(review);
  return review;
}

export function createAndAddReview(
  goal: GoalController,
  params: {
    reflection: string;
    challenges?: string | null;
    adjustments?: string | null;
    systemContext: GoalReviewSystemContext;
  },
): GoalReview {
  ensureNotDeleted(goal);
  const review = GoalReview.create({
    goalId: goal.id,
    reflection: params.reflection,
    challenges: params.challenges,
    adjustments: params.adjustments,
    systemContext: params.systemContext,
    reviewedAt: params.systemContext.windowEndAt,
  });
  goal._props.goalReviews.push(review);
  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:review-added']>('goal:review-added', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    review: review.toServerDTO() as GoalReviewServerDTO,
  });
  return review;
}

/**
 * 📊 获取最新的回顾记录
 */
export function getLatestReview(goal: GoalController): GoalReview | null {
  if (goal._props.goalReviews.length === 0) return null;
  return goal._props.goalReviews[goal._props.goalReviews.length - 1];
}

export function updateReview(
  goal: GoalController,
  reviewId: string,
  params: {
    reflection?: string;
    challenges?: string | null;
    adjustments?: string | null;
  },
): void {
  ensureNotDeleted(goal);
  const review = goal._props.goalReviews.find((item) => item.id === reviewId);
  if (!review) throw new GoalReviewNotFoundError(reviewId);
  if (params.reflection !== undefined) review.updateReflection(params.reflection);
  if (params.challenges !== undefined) review.updateChallenges(params.challenges);
  if (params.adjustments !== undefined) review.updateAdjustments(params.adjustments);
  goal._props.updatedAt = Date.now();
}

/**
 * ✅ 删除回顾
 * @throws {GoalDeletedError} 当目标已删除时
 */
export function removeReview(goal: GoalController, reviewId: string): GoalReview | null {
  ensureNotDeleted(goal);

  const index = goal._props.goalReviews.findIndex((r) => r.id === reviewId);
  if (index !== -1) {
    const removed = goal._props.goalReviews.splice(index, 1)[0];
    goal._props.updatedAt = Date.now();
    return removed;
  }
  return null;
}
