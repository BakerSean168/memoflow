import { computed, type MaybeRefOrGetter, toValue } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { GetTaskWorkspaceReq } from '@memoflow/task-workspace-contracts';
import { useTaskUiHost } from '../task-ui-host';

export function useTaskPlanWorkspaceQuery(
  id: MaybeRefOrGetter<string | undefined | null>,
  request?: GetTaskWorkspaceReq,
) {
  const taskHost = useTaskUiHost();
  const service = taskHost.useStrictInject(taskHost.TASK_SERVICE_KEY, 'TaskService');
  const identityScope = taskHost.useServerStateIdentityScope();
  const query = useQuery(() => {
    const planId = toValue(id);
    return {
      queryKey: taskHost.taskPlanQueryKeys.workspace(
        identityScope(),
        planId ?? '',
        Number(request?.recentLimit ?? 5),
      ),
      enabled: !!planId && planId !== 'new',
      queryFn: async () => {
        const result = await service.getWorkspace(planId as string, request);
        if (!result.ok) throw result.error;
        return result.data;
      },
    };
  });
  return { query, workspace: computed(() => query.data.value ?? null), refetch: query.refetch };
}
