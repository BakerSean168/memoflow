import { computed, type MaybeRefOrGetter, toValue } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useI18n } from 'vue-i18n';
import { unwrap } from '@memoflow/transport-contracts/result';
import { translateResultErrorMessage as translateResultError } from '@memoflow/transport-contracts/result';
import { useTaskUiHost } from '../task-ui-host';

/** Task owns the occurrence read; mutations patch this same identity-scoped cache. */
export function useTaskOccurrenceDetailQuery(id: MaybeRefOrGetter<string>) {
  const taskHost = useTaskUiHost();
  const service = taskHost.useStrictInject(taskHost.TASK_SERVICE_KEY, 'TaskService');
  const resolveIdentityScope = taskHost.useServerStateIdentityScope();
  const { t } = useI18n();
  const query = useQuery(() => {
    const occurrenceId = toValue(id);
    return {
      queryKey: taskHost.taskOccurrenceQueryKeys.detail(resolveIdentityScope(), occurrenceId),
      queryFn: async () => unwrap(await service.getOccurrence(occurrenceId)),
      enabled: !!occurrenceId,
      staleTime: taskHost.TASK_OCCURRENCE_STALE_TIME_MS,
    };
  });
  return {
    query,
    occurrence: computed(() => query.data.value ?? null),
    isLoading: computed(() => query.isLoading.value),
    error: computed(() =>
      query.error.value
        ? translateResultError(query.error.value, t, {
            fallbackKey: 'task.error.loadInstancesFailed',
          })
        : null,
    ),
    refetch: query.refetch,
  };
}
