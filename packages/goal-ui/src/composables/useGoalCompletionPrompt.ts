import { computed, ref, watch, type Ref } from 'vue';
import type { GoalClientDTO } from '@memoflow/goal-contracts';

/**
 * Session-scoped dismissal: cancelling the 100% prompt suppresses it for that
 * goal until progress drops below 100% (e.g. a contribution is retracted),
 * after which reaching 100% again may prompt once more.
 */
const dismissedGoalIds = new Set<string>();

export function isGoalCompletionPromptCandidate(goal: GoalClientDTO): boolean {
  return (
    goal.status === 'InProgress' &&
    !goal.archivedAt &&
    !goal.deletedAt &&
    goal.totalKeyResults > 0 &&
    goal.overallProgress >= 100
  );
}

export function useGoalCompletionPrompt(
  goals: Ref<readonly GoalClientDTO[]>,
  completeGoal: (id: string) => Promise<boolean>,
) {
  const confirming = ref(false);
  // Bumped on dismissal so the candidate recomputes against the session set.
  const dismissalVersion = ref(0);

  watch(
    goals,
    (current) => {
      for (const goal of current) {
        if (!isGoalCompletionPromptCandidate(goal)) {
          dismissedGoalIds.delete(String(goal.id));
        }
      }
    },
    { immediate: true },
  );

  const promptGoal = computed<GoalClientDTO | null>(() => {
    void dismissalVersion.value;
    return (
      goals.value.find(
        (goal) => isGoalCompletionPromptCandidate(goal) && !dismissedGoalIds.has(String(goal.id)),
      ) ?? null
    );
  });

  function dismiss(): void {
    if (promptGoal.value) dismissedGoalIds.add(String(promptGoal.value.id));
    dismissalVersion.value += 1;
  }

  async function confirm(): Promise<void> {
    const goal = promptGoal.value;
    if (!goal || confirming.value) return;
    confirming.value = true;
    try {
      // Only suppress on success; a failed completion may prompt again.
      if (await completeGoal(String(goal.id))) dismiss();
    } finally {
      confirming.value = false;
    }
  }

  return { promptGoal, confirming, dismiss, confirm };
}
