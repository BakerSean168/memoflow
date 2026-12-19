/**
 * Residual 975: taskHost.createComposableHandleError toast report path.
 */
import { hashKey, isCancelledError, QueryObserver } from '@tanstack/vue-query';
import { computed, inject, onScopeDispose, shallowRef, watch } from 'vue';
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
import { useTaskUiHost } from '../task-ui-host';

type TaskOccurrenceDTO = ReturnType<typeof useTaskStore>['instances'][number];

export function useTaskOccurrences() {
  const taskHost = useTaskUiHost();
  const service = taskHost.useStrictInject(taskHost.TASK_SERVICE_KEY, 'TaskService');
  const desktopApi = inject(taskHost.DESKTOP_AUTH_API_KEY, undefined);
  const store = useTaskStore();
  const runtime = taskHost.useServerStateRuntime();
  const resolveIdentityScope = taskHost.useServerStateIdentityScope();
  const { t } = useI18n();

  // Each surface owns just its selected range. A calendar week must never
  // contribute rows to Today, even while both cache entries are still fresh.
  const rangeRows = shallowRef<TaskOccurrenceDTO[] | null>([]);
  const rangeLoading = shallowRef(false);
  const rangeError = shallowRef<string | null>(null);
  const instances = computed(() => rangeRows.value ?? store.instances);
  let observer: QueryObserver<TaskOccurrenceDTO[]> | undefined;

  function clearRange() {
    observer?.destroy();
    observer = undefined;
    rangeRows.value = [];
    rangeLoading.value = false;
    rangeError.value = null;
  }
  watch(resolveIdentityScope, clearRange, { flush: 'sync' });
  onScopeDispose(clearRange);

  function observeRange(queryKey: readonly unknown[], identityScope: string) {
    if (observer?.getCurrentQuery().queryHash === hashKey(queryKey)) return;
    observer?.destroy();
    // fetchQuery below and the invalidation dispatcher own reads. The observer
    // only follows this key's successful snapshots, including mutation patches.
    observer = new QueryObserver<TaskOccurrenceDTO[]>(runtime.queryClient, {
      queryKey,
      enabled: false,
    });
    rangeRows.value = observer.getCurrentResult().data ?? [];
    observer.subscribe(({ data }) => {
      if (identityScope === resolveIdentityScope()) rangeRows.value = data ?? [];
    });
  }

  function createErrorHandler(setError: (message: string) => void) {
    return taskHost.createComposableHandleError({
      t,
      setError,
      report: (message) => {
        toast.error(t('task.error.operationFailed'), { description: message });
      },
    });
  }

  const handleError = createErrorHandler((message) => store.setError(message));
  const handleRangeError = createErrorHandler((message) => {
    rangeError.value = message;
    store.setError(message);
  });

  async function executeTaskOperation<T>(
    operation: () => Promise<Result<T>>,
    fallbackKey: string,
    options: { suppressErrorReport?: boolean } = {},
  ): Promise<Result<T>> {
    return taskHost.executeDesktopAuthenticatedResult({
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

  async function refreshTemplateProjection(
    templateId: string,
    identityScope: string,
  ): Promise<void> {
    const result = await executeTaskOperation(
      () => service.getPlan(templateId),
      'task.error.loadTemplatesFailed',
    );
    if (result.ok && resolveIdentityScope() === identityScope) {
      // 模板投影现在属于 Query Cache authority；instance mutation 仍以本地 patch 收敛。
      patchTaskPlanEverywhere(
        runtime.queryClient,
        identityScope,
        result.data,
        taskHost.taskPlanQueryKeys,
      );
    }
  }

  function patchRanges(dto: TaskOccurrenceDTO, identityScope: string) {
    const client = runtime.queryClient;
    const prefix = taskHost.taskOccurrenceQueryKeys.ranges(identityScope);
    const calendar = taskHost.getProductTime().calendar;
    const date = dto.scheduleSnapshot.date;
    const open = dto.status === 'Pending' || dto.status === 'InProgress';
    let reading = false;
    for (const query of client.getQueryCache().findAll({ queryKey: prefix })) {
      if (query.state.fetchStatus === 'fetching') reading = true;
      // A single mutation cannot certify an invalidated window as complete.
      if (query.state.isInvalidated) continue;
      const rows = client.getQueryData<TaskOccurrenceDTO[]>(query.queryKey);
      if (!rows) continue;
      const [start, end, options] = query.queryKey.slice(prefix.length);
      if (typeof start !== 'number' || typeof end !== 'number') continue;
      const includeOverdue =
        typeof options === 'object' &&
        options !== null &&
        'includeOverdueOpen' in options &&
        options.includeOverdueOpen === true;
      // Match the owner read: inclusive product days, plus earlier open facts
      // only when requested, and earlier items completed within this range so
      // overdue completion animations and "completed today" views stay intact.
      const first = calendar.toYmd(start);
      const completedAt =
        dto.status === 'Completed'
          ? dto.result?.kind === 'Completed'
            ? dto.result.recordedAt
            : dto.updatedAt
          : null;
      const completedInRange = completedAt != null && completedAt >= start && completedAt <= end;
      const belongs =
        date < first ? includeOverdue && (open || completedInRange) : date <= calendar.toYmd(end);
      const index = rows.findIndex((item) => item.id === dto.id);
      if (!belongs && index === -1) continue;
      const next = rows.slice();
      if (!belongs) next.splice(index, 1);
      else if (index < 0) next.push(dto);
      else next[index] = dto;
      client.setQueryData(query.queryKey, next, { updatedAt: query.state.dataUpdatedAt });
    }
    // Cancel a pre-commit owner read before it can overwrite the new membership.
    if (reading)
      void runtime.dispatcher.invalidate({
        target: 'task-occurrence',
        identityScope,
        source: 'mutation',
      });
  }

  async function updateInstanceProjection(
    dto: TaskOccurrenceDTO,
    identityScope: string,
  ): Promise<TaskOccurrenceDTO> {
    if (identityScope !== resolveIdentityScope()) return dto;
    store.updateInstance(dto);
    runtime.queryClient.setQueryData(
      taskHost.taskOccurrenceQueryKeys.detail(identityScope, String(dto.id)),
      dto,
    );
    patchRanges(dto, identityScope);
    await refreshTemplateProjection(String(dto.planId), identityScope);
    return dto;
  }

  async function fetchInstances(query?: Record<string, unknown>) {
    clearRange();
    rangeRows.value = null;
    store.setLoading(true);
    store.setError(null);
    try {
      const payload = taskHost.sanitizeForIpc(query) as Parameters<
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
    const queryKey = taskHost.taskOccurrenceQueryKeys.range(
      identityScope,
      startDate,
      endDate,
      includeOverdueOpen,
    );
    const cachedInstances = runtime.queryClient.getQueryData<TaskOccurrenceDTO[]>(queryKey);
    observeRange(queryKey, identityScope);
    const selected = observer;
    rangeError.value = null;
    rangeLoading.value = cachedInstances === undefined;
    store.setLoading(rangeLoading.value);
    store.setError(null);
    try {
      const instances = await runtime.queryClient.fetchQuery<TaskOccurrenceDTO[]>({
        queryKey,
        staleTime: options.force ? 0 : taskHost.TASK_OCCURRENCE_STALE_TIME_MS,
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
      return instances;
    } catch (error) {
      if (
        !isCancelledError(error) &&
        selected === observer &&
        identityScope === resolveIdentityScope()
      )
        handleRangeError(error, 'task.error.loadInstancesFailed');
      return identityScope === resolveIdentityScope() ? (cachedInstances ?? []) : [];
    } finally {
      if (selected === observer && identityScope === resolveIdentityScope()) {
        rangeLoading.value = false;
        store.setLoading(false);
      }
    }
  }

  async function startOccurrence(id: string) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () => service.startOccurrence(id),
      'task.error.startFailed',
    );
    if (result.ok) {
      return updateInstanceProjection(result.data, identityScope);
    }
    return null;
  }

  async function completeOccurrence(id: string, request?: CompleteTaskOccurrenceReq) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () => service.completeOccurrence(id, taskHost.sanitizeForIpc(request)),
      'task.error.completeFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data, identityScope);
      toast.success(t('task.error.completeSuccess'));
      return dto;
    }
    return null;
  }

  async function uncompleteOccurrence(id: string) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () => service.uncompleteOccurrence(id),
      'task.error.uncompleteFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data, identityScope);
      toast.success(t('task.error.uncompleteSuccess'));
      return dto;
    }
    return null;
  }

  async function markOccurrenceMissed(id: string) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () => service.markOccurrenceMissed(id),
      'task.error.markMissedFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data, identityScope);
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
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () =>
        service.rescheduleOccurrence(id, taskHost.sanitizeForIpc(request) as RescheduleTaskInput),
      'task.error.operationFailed',
      options,
    );
    if (result.ok) {
      await updateInstanceProjection(result.data, identityScope);
    }
    return result;
  }

  async function setOccurrenceChecklistItem(
    id: string,
    request: SetTaskOccurrenceChecklistItemReq,
  ) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () =>
        service.setOccurrenceChecklistItem(
          id,
          taskHost.sanitizeForIpc(request) as SetTaskOccurrenceChecklistItemReq,
        ),
      'task.error.operationFailed',
    );
    if (result.ok) {
      return updateInstanceProjection(result.data, identityScope);
    }
    return null;
  }

  async function skipOccurrence(id: string) {
    const identityScope = resolveIdentityScope();
    const result = await executeTaskOperation(
      () => service.skipOccurrence(id),
      'task.error.skipFailed',
    );
    if (result.ok) {
      const dto = await updateInstanceProjection(result.data, identityScope);
      toast.success(t('task.error.skipSuccess'));
      return dto;
    }
    return null;
  }

  return {
    instances,
    rangeLoading: computed(() => rangeLoading.value),
    rangeError: computed(() => rangeError.value),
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
