/**
 * Residual 975: taskUiHost.createComposableHandleError toast report path.
 */
import { inject } from 'vue';
import { toast } from 'vue-sonner';
import { useI18n } from 'vue-i18n';
import { useTaskStore } from '../stores/task-store';
import type {
  CompleteTaskOccurrenceReq,
  RescheduleTaskInput,
  SetTaskOccurrenceChecklistItemReq,
} from '@memoflow/task-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { patchTaskPlanEverywhere } from './taskPlanCache';
import { taskUiHost } from '../task-ui-host';

type TaskOccurrenceDTO = ReturnType<typeof useTaskStore>['instances'][number];

/**
 * Union of two occurrence lists by id; the incoming copy wins on conflict.
 * The task store is shared by every Planner consumer, so a narrow range fetch
 * (e.g. the shell capsule's today-only read) merges into the facts a wide view
 * already loaded instead of replacing them. Each consumer filters the shared
 * store to its own window; see useCalendarView.
 */
function mergeInstancesById(
  current: TaskOccurrenceDTO[],
  incoming: TaskOccurrenceDTO[],
): TaskOccurrenceDTO[] {
  const byId = new Map(current.map((item) => [String(item.id), item]));
  for (const item of incoming) byId.set(String(item.id), item);
  return [...byId.values()];
}

export function useTaskOccurrences() {
  const service = taskUiHost.useStrictInject(taskUiHost.TASK_SERVICE_KEY, 'TaskService');
  const desktopApi = inject(taskUiHost.DESKTOP_AUTH_API_KEY, undefined);
  const store = useTaskStore();
  const runtime = taskUiHost.useServerStateRuntime();
  const resolveIdentityScope = taskUiHost.useServerStateIdentityScope();
  const { t } = useI18n();

  const handleError = taskUiHost.createComposableHandleError({
    t,
    setError: (message) => store.setError(message),
    report: (message) => {
      toast.error(t('task.error.operationFailed'), { description: message });
    },
  });

  async function executeTaskOperation<T>(
    operation: () => Promise<Result<T>>,
    fallbackKey: string,
    options: { suppressErrorReport?: boolean } = {},
  ): Promise<Result<T>> {
    return taskUiHost.executeDesktopAuthenticatedResult({
      operation,
      logScope: 'Task',
      t,
      fallbackKey,
      desktopApi,
      onError: options.suppressErrorReport
        ? undefined
        : (error) => {
            handleError(error, fallbackKey);
          },
    });
  }

  async function refreshTemplateProjection(templateId: string): Promise<void> {
    const result = await executeTaskOperation(
      () => service.getPlan(templateId),
      'task.error.loadTemplatesFailed',
    );
    if (result.ok) {
      // 模板投影现在属于 Query Cache authority；instance mutation 仍以本地 patch 收敛。
      patchTaskPlanEverywhere(runtime.queryClient, resolveIdentityScope(), result.data);
    }
  }

  async function updateInstanceProjection(dto: TaskOccurrenceDTO): Promise<TaskOccurrenceDTO> {
    store.updateInstance(dto);
    runtime.queryClient.setQueryData(
      taskUiHost.taskOccurrenceQueryKeys.detail(resolveIdentityScope(), String(dto.id)),
      dto,
    );
    runtime.queryClient.setQueriesData<TaskOccurrenceDTO[]>(
      { queryKey: taskUiHost.taskOccurrenceQueryKeys.ranges(resolveIdentityScope()) },
      (current) =>
        current?.map((item) => (String(item.id) === String(dto.id) ? dto : item)) ?? current,
    );
    await refreshTemplateProjection(String(dto.planId));
    return dto;
  }

  async function fetchInstances(query?: Record<string, unknown>) {
    store.setLoading(true);
    store.setError(null);
    try {
      const payload = taskUiHost.sanitizeForIpc(query) as Parameters<
        typeof service.listOccurrences
      >[0];
      const result = await executeTaskOperation(
        () => service.listOccurrences(payload),
        'task.error.loadInstancesFailed',
      );

      if (result.ok) {
        store.setInstances(result.data ?? []);
      }
    } finally {
      store.setLoading(false);
    }
  }

  async function fetchInstancesByDateRange(
    startDate: number,
    endDate: number,
    options: { force?: boolean; includeOverdueOpen?: boolean } = {},
  ) {
    const identityScope = resolveIdentityScope();
    const includeOverdueOpen = options.includeOverdueOpen ?? false;
    const queryKey = taskUiHost.taskOccurrenceQueryKeys.range(
      identityScope,
      startDate,
      endDate,
      includeOverdueOpen,
    );
    const cachedInstances = runtime.queryClient.getQueryData<TaskOccurrenceDTO[]>(queryKey);
    if (cachedInstances) store.setInstances(mergeInstancesById(store.instances, cachedInstances));
    store.setLoading(cachedInstances === undefined);
    store.setError(null);
    try {
      const instances = await runtime.queryClient.fetchQuery<TaskOccurrenceDTO[]>({
        queryKey,
        staleTime: options.force ? 0 : taskUiHost.TASK_OCCURRENCE_STALE_TIME_MS,
        queryFn: async () => {
          const result = await executeTaskOperation(
            () =>
              service.listOccurrencesByDateRange(startDate, endDate, {
                includeOverdueOpen,
              }),
            'task.error.loadInstancesFailed',
            { suppressErrorReport: true },
          );
          if (!result.ok) throw result.error;
          return result.data ?? [];
        },
      });
      if (identityScope !== resolveIdentityScope()) return [];
      store.setInstances(mergeInstancesById(store.instances, instances));
      return instances;
    } catch (error) {
      if (identityScope === resolveIdentityScope())
        handleError(error, 'task.error.loadInstancesFailed');
      return identityScope === resolveIdentityScope() ? (cachedInstances ?? []) : [];
    } finally {
      if (identityScope === resolveIdentityScope()) store.setLoading(false);
    }
  }

  async function startOccurrence(id: string) {
    const result = await executeTaskOperation(
      () => service.startOccurrence(id),
      'task.error.startFailed',
    );
    if (result.ok) {
      return updateInstanceProjection(result.data);
    }
    return null;
  }

  async function completeOccurrence(id: string, request?: CompleteTaskOccurrenceReq) {
    const result = await executeTaskOperation(
      () => service.completeOccurrence(id, taskUiHost.sanitizeForIpc(request)),
      'task.error.completeFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data);
      toast.success(t('task.error.completeSuccess'));
      return dto;
    }
    return null;
  }

  async function uncompleteOccurrence(id: string) {
    const result = await executeTaskOperation(
      () => service.uncompleteOccurrence(id),
      'task.error.uncompleteFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data);
      toast.success(t('task.error.uncompleteSuccess'));
      return dto;
    }
    return null;
  }

  async function markOccurrenceMissed(id: string) {
    const result = await executeTaskOperation(
      () => service.markOccurrenceMissed(id),
      'task.error.markMissedFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data);
      toast.success(t('task.error.markMissedSuccess'));
      return dto;
    }
    return null;
  }

  async function rescheduleOccurrence(
    id: string,
    request: RescheduleTaskInput,
    options: { suppressErrorReport?: boolean } = {},
  ) {
    const result = await executeTaskOperation(
      () =>
        service.rescheduleOccurrence(id, taskUiHost.sanitizeForIpc(request) as RescheduleTaskInput),
      'task.error.operationFailed',
      options,
    );
    if (result.ok) {
      await updateInstanceProjection(result.data);
    }
    return result;
  }

  async function setOccurrenceChecklistItem(
    id: string,
    request: SetTaskOccurrenceChecklistItemReq,
  ) {
    const result = await executeTaskOperation(
      () =>
        service.setOccurrenceChecklistItem(
          id,
          taskUiHost.sanitizeForIpc(request) as SetTaskOccurrenceChecklistItemReq,
        ),
      'task.error.operationFailed',
    );
    if (result.ok) {
      return updateInstanceProjection(result.data);
    }
    return null;
  }

  async function skipOccurrence(id: string) {
    const result = await executeTaskOperation(
      () => service.skipOccurrence(id),
      'task.error.skipFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data);
      toast.success(t('task.error.skipSuccess'));
      return dto;
    }
    return null;
  }

  return {
    fetchInstances,
    fetchInstancesByDateRange,
    startOccurrence,
    completeOccurrence,
    uncompleteOccurrence,
    markOccurrenceMissed,
    rescheduleOccurrence,
    setOccurrenceChecklistItem,
    skipOccurrence,
  };
}
