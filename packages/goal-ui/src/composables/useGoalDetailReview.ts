import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  onBeforeRouteLeave,
  onBeforeRouteUpdate,
  type NavigationGuard,
  type RouteLocationNormalizedLoaded,
  type Router,
} from 'vue-router';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { GoalReviewClientDTO } from '@memoflow/goal-contracts';
import type { GoalWorkspaceReadModel } from '@memoflow/goal-workspace-contracts';
import { useGoalSurfaceLeaveGuard, useGoalSurfaceStatus } from './goalSurfaceHost';

export interface GoalReviewOps {
  goalId: Ref<string>;
  goal: ComputedRef<GoalWorkspaceReadModel['goal'] | null>;
  workspace: Ref<GoalWorkspaceReadModel | null>;
  reviewedReviewId: ComputedRef<string>;
  reviewDetailOpen: ComputedRef<boolean>;
  reviewCreateOpen: ComputedRef<boolean>;
  refresh: () => Promise<GoalWorkspaceReadModel | null>;
  service: GoalClientPort;
  route: RouteLocationNormalizedLoaded;
  router: Router;
}

/**
 * Review surface state machine for GoalDetailView: detail loading from route
 * + workspace preview cache, create-save transition, and the leave guard on
 * the review draft surface.
 */
export function useGoalDetailReview(ops: GoalReviewOps) {
  const { t } = useI18n();

  const reviewDraftDirty = ref(false);
  const reviewDraftBusy = ref(false);
  const reviewSaveTransition = ref(false);
  const reviewSurfaceStatus = computed<'clean' | 'dirty' | 'busy'>(() => {
    if (reviewDraftBusy.value || reviewSaveTransition.value) return 'busy';
    return reviewDraftDirty.value ? 'dirty' : 'clean';
  });
  useGoalSurfaceStatus(reviewSurfaceStatus);

  const surfaceLeaveGuard = useGoalSurfaceLeaveGuard();
  const guardReviewDraft: NavigationGuard = (to, from) => {
    if (from.name !== 'goal-review-create') return true;
    const sameDraft =
      to.name === 'goal-review-create' &&
      String(to.params.goalId ?? '') === String(from.params.goalId ?? '');
    if (reviewSurfaceStatus.value === 'busy') return false;
    if (sameDraft) return true;
    if (!reviewDraftDirty.value) return true;
    return surfaceLeaveGuard(t, to);
  };
  onBeforeRouteUpdate(guardReviewDraft);
  onBeforeRouteLeave(guardReviewDraft);

  const reviewDetail = ref<GoalReviewClientDTO | null>(null);
  const reviewDetailLoading = ref(false);
  const reviewDetailError = ref(false);
  const reviewHistoryGoalId = ref('');
  const reviewHistory = ref<GoalReviewClientDTO[]>([]);
  let reviewDetailRequest = 0;

  async function syncReviewDetailFromRoute(): Promise<void> {
    const session = ++reviewDetailRequest;
    reviewDetailError.value = false;
    if (!ops.reviewDetailOpen.value || !ops.goal.value || !ops.reviewedReviewId.value) {
      reviewDetail.value = null;
      reviewDetailLoading.value = false;
      return;
    }

    const reviewId = ops.reviewedReviewId.value;
    const preview =
      ops.workspace.value?.recentReviews.find((item) => String(item.id) === reviewId) ?? null;
    if (preview) {
      reviewDetail.value = preview;
      reviewDetailLoading.value = false;
      return;
    }

    if (reviewHistoryGoalId.value === ops.goalId.value) {
      const cached = reviewHistory.value.find((item) => String(item.id) === reviewId);
      if (cached) {
        reviewDetail.value = cached;
        reviewDetailLoading.value = false;
        return;
      }
    }

    reviewDetail.value = null;
    reviewDetailLoading.value = true;
    try {
      const requestedGoalId = ops.goalId.value;
      const result = await ops.service.getGoalReviews(requestedGoalId);
      if (
        session !== reviewDetailRequest ||
        requestedGoalId !== ops.goalId.value ||
        reviewId !== ops.reviewedReviewId.value
      ) {
        return;
      }
      if (!result.ok) {
        reviewDetailError.value = true;
        return;
      }
      const reviews = result.data.reviews;
      reviewHistoryGoalId.value = requestedGoalId;
      reviewHistory.value = reviews;
      reviewDetail.value = reviews.find((item) => String(item.id) === reviewId) ?? null;
    } catch {
      if (session === reviewDetailRequest) reviewDetailError.value = true;
    } finally {
      if (session === reviewDetailRequest) reviewDetailLoading.value = false;
    }
  }

  watch(
    () =>
      [
        ops.reviewDetailOpen.value,
        ops.goalId.value,
        ops.reviewedReviewId.value,
        ops.workspace.value,
      ] as const,
    () => void syncReviewDetailFromRoute(),
    { immediate: true },
  );

  async function handleReviewSaved(review: GoalReviewClientDTO): Promise<void> {
    const ownerId = ops.goalId.value;
    reviewSaveTransition.value = true;
    reviewDraftDirty.value = false;
    reviewHistory.value = [
      review,
      ...(reviewHistoryGoalId.value === ownerId
        ? reviewHistory.value.filter((item) => item.id !== review.id)
        : []),
    ];
    reviewHistoryGoalId.value = ownerId;
    reviewDetail.value = review;
    reviewDetailError.value = false;
    try {
      await ops.refresh();
      reviewDraftBusy.value = false;
      reviewSaveTransition.value = false;
      // Dirty has already been cleared; the shell and route guards see a clean surface.
      await nextTick();
      await ops.router.push({
        name: 'goal-review-detail',
        params: { goalId: ownerId, reviewId: review.id },
        query: ops.route.query,
        hash: ops.route.hash,
      });
    } finally {
      reviewSaveTransition.value = false;
    }
  }

  return {
    reviewDraftDirty,
    reviewDraftBusy,
    reviewSaveTransition,
    reviewSurfaceStatus,
    reviewDetail,
    reviewDetailLoading,
    reviewDetailError,
    syncReviewDetailFromRoute,
    handleReviewSaved,
  };
}
