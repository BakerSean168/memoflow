import { useGoalUiHost } from '../goal-ui-host';
import { computed, ref, onScopeDispose, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { isCancelledError } from '@tanstack/vue-query';
import type { GoalHomeProgressSummary } from '@memoflow/goal-contracts';

const emptySummary: GoalHomeProgressSummary = {
  activeCount: 0,
  goals: [],
};

/** Goal-owned Home progress read model. No cross-domain aggregate or cache truth. */
export function useGoalHomeSummary() {
  const goalHost = useGoalUiHost();
  const service = goalHost.useStrictInject(goalHost.GOAL_SERVICE_KEY, 'GoalService');
  const runtime = goalHost.useServerStateRuntime();
  const resolveIdentityScope = goalHost.useServerStateIdentityScope();
  const { t } = useI18n();
  const queryKey = () => goalHost.goalHomeQueryKeys.summary(resolveIdentityScope());
  const summary = ref<GoalHomeProgressSummary>(
    runtime.queryClient.getQueryData<GoalHomeProgressSummary>(queryKey()) ?? { ...emptySummary },
  );
  const isLoading = ref(false);
  const error = ref<string | null>(null);

  const handleError = goalHost.createComposableHandleError({
    t,
    setError: (message) => {
      error.value = message;
    },
  });

  let request = 0;
  async function load(force: boolean) {
    const version = ++request;
    const scope = resolveIdentityScope();
    isLoading.value =
      runtime.queryClient.getQueryData<GoalHomeProgressSummary>(queryKey()) === undefined;
    error.value = null;
    try {
      const next = await runtime.queryClient.fetchQuery<GoalHomeProgressSummary>({
        queryKey: queryKey(),
        staleTime: force ? 0 : goalHost.GOAL_HOME_STALE_TIME_MS,
        queryFn: async () => {
          const result = await service.getHomeSummary();
          if (!result.ok) throw result.error;
          return result.data;
        },
      });
      if (version === request && scope === resolveIdentityScope()) summary.value = next;
    } catch (cause) {
      if (isCancelledError(cause)) return;
      if (version !== request || scope !== resolveIdentityScope()) return;
      handleError(cause, 'goal.error.loadFailed');
    } finally {
      if (version === request) isLoading.value = false;
    }
  }

  /** Cache-aware read for lightweight shell surfaces. */
  function ensure() {
    return load(false);
  }

  /** Explicit owner refresh for active pages/reconciliation/retry. */
  function refresh() {
    return load(true);
  }

  const stop = runtime.dispatcher.subscribe((event) => {
    if (event.target === 'goal-home' && event.identityScope === resolveIdentityScope())
      void load(false);
  });
  watch(resolveIdentityScope, () => {
    request++;
    summary.value = { activeCount: 0, goals: [] };
    void load(false);
  });
  onScopeDispose(() => {
    request++;
    stop();
  });

  return {
    summary,
    goals: computed(() => summary.value.goals),
    activeCount: computed(() => summary.value.activeCount),
    isLoading,
    error,
    ensure,
    refresh,
  };
}
