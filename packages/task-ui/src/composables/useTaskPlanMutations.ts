/**
 * useTaskPlanMutations — Task plan server-state mutations (pilot authority, §3.4).
 *
 * - create / single delete / batch delete：**server-confirmed**（不伪造临时 id、不猜测多
 *   projection；batch 保持逐项、首错停止、已成功项不回滚的 API 语义）；
 * - update / activate / pause：**optimistic pilot** —— cancel 受影响的 queries、
 *   snapshot 全部匹配 list/detail/graph entries、按 id patch；任一 failure exact restore
 *   快照；onSettled 一律经 dispatcher invalidate（组件不再手动 refresh）。
 *
 * 所有 service 调用继续走 `taskHost.executeDesktopAuthenticatedResult`（Desktop auth recovery），
 * 网络失败经 runtime `networkMode: 'always'` + `retry:0` 立即进入 onError/rollback。
 */
import { computed, inject } from 'vue';
import { useMutation } from '@tanstack/vue-query';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { unwrap, type Result } from '@memoflow/transport-contracts/result';
import type {
  CreateTaskPlanReq,
  TaskPlanClientDTO,
  UpdateTaskPlanReq,
} from '@memoflow/task-contracts';
import {
  getTaskPlanFromCache,
  mergeTaskPlanUpdate,
  patchTaskPlanEverywhere,
  removeTaskPlanFromCache,
  restoreTaskPlanSnapshot,
  snapshotTaskPlanCache,
} from './taskPlanCache';
import { useTaskUiHost } from '../task-ui-host';

/** Feedback intent for create (plan §2.2: preserve occurrenceCount/todayOccurrenceCreated feedback). */
export type CreatePlanFeedbackIntent = 'plan' | 'quick';

/**
 * Create the Task plan mutation set (create/update/delete/batch/activate/pause/archive).
 * 创建任务计划 mutation 集合。
 */
export function useTaskPlanMutations() {
  const taskHost = useTaskUiHost();
  const service = taskHost.useStrictInject(taskHost.TASK_SERVICE_KEY, 'TaskService');
  const desktopApi = inject(taskHost.DESKTOP_AUTH_API_KEY, undefined);
  const runtime = taskHost.useServerStateRuntime();
  const resolveIdentityScope = taskHost.useServerStateIdentityScope();
  const { t } = useI18n();

  const handleError = taskHost.createComposableHandleError({
    t,
    setError: () => {},
    report: (message) => {
      toast.error(t('task.error.operationFailed'), { description: message });
    },
  });

  async function executeTaskOperation<T>(
    operation: () => Promise<Result<T>>,
    fallbackKey: string,
  ): Promise<Result<T>> {
    return taskHost.executeDesktopAuthenticatedResult({
      operation,
      logScope: 'Task',
      t,
      fallbackKey,
      desktopApi,
      onError: (error) => {
        handleError(error, fallbackKey);
      },
    });
  }

  function createFeedbackKey(
    feedbackIntent: CreatePlanFeedbackIntent,
    todayOccurrenceCreated: boolean,
  ): string {
    if (feedbackIntent === 'quick') {
      return todayOccurrenceCreated
        ? 'task.error.createQuickTaskWithTodayInstanceSuccess'
        : 'task.error.createQuickTaskWithoutTodayInstanceSuccess';
    }
    return todayOccurrenceCreated
      ? 'task.error.createPlanWithTodayInstanceSuccess'
      : 'task.error.createPlanWithoutTodayInstanceSuccess';
  }

  const createPlan = useMutation({
    mutationFn: async ({
      req,
    }: {
      req: CreateTaskPlanReq;
      feedbackIntent?: CreatePlanFeedbackIntent;
    }) => {
      const result = await executeTaskOperation(
        () => service.createPlan(taskHost.sanitizeForIpc(req)),
        'task.error.createFailed',
      );
      return unwrap(result);
    },
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSuccess: (data, _vars, context) => {
      // Seed the detail key from the server response (plan §3.4).
      // 用 server 返回的 plan seed detail key（§3.4）。
      patchTaskPlanEverywhere(
        runtime.queryClient,
        context!.identityScope,
        data.plan,
        taskHost.taskPlanQueryKeys,
      );
      toast.success(
        t(createFeedbackKey(_vars.feedbackIntent ?? 'plan', data.todayOccurrenceCreated), {
          count: data.occurrenceCount,
        }),
      );
    },
    onSettled: (_data, _error, _vars, context) => {
      void runtime.dispatcher.invalidate({
        target: 'task-plan',
        identityScope: context!.identityScope,
        source: 'mutation',
      });
    },
  });

  const updatePlan = useMutation({
    mutationFn: async ({ id, req }: { id: string; req: UpdateTaskPlanReq }) => {
      const result = await executeTaskOperation(
        () => service.updatePlan(id, taskHost.sanitizeForIpc(req)),
        'task.error.updateFailed',
      );
      return unwrap(result);
    },
    onMutate: async ({ id, req }) => {
      const identityScope = resolveIdentityScope();
      await runtime.queryClient.cancelQueries({
        queryKey: ['server-state', 'task-plan', identityScope],
      });
      const snapshot = snapshotTaskPlanCache(
        runtime.queryClient,
        identityScope,
        taskHost.taskPlanQueryKeys,
      );
      const optimistic = mergeTaskPlanUpdate(
        runtime.queryClient,
        identityScope,
        id,
        req,
        taskHost.taskPlanQueryKeys,
      );
      if (optimistic) {
        patchTaskPlanEverywhere(
          runtime.queryClient,
          identityScope,
          optimistic,
          taskHost.taskPlanQueryKeys,
        );
      }
      return { snapshot, identityScope };
    },
    onError: (_error, _vars, context) => {
      if (context?.snapshot) {
        restoreTaskPlanSnapshot(
          runtime.queryClient,
          context!.identityScope,
          context.snapshot,
          taskHost.taskPlanQueryKeys,
        );
      }
    },
    onSuccess: (dto, _vars, context) => {
      patchTaskPlanEverywhere(
        runtime.queryClient,
        context!.identityScope,
        dto,
        taskHost.taskPlanQueryKeys,
      );
      toast.success(t('task.error.updateSuccess'));
    },
    onSettled: (_data, _error, vars, context) => {
      void runtime.dispatcher.invalidate({
        target: 'task-plan',
        identityScope: context!.identityScope,
        source: 'mutation',
        entityId: vars.id,
      });
    },
  });

  const deletePlan = useMutation({
    mutationFn: async (id: string) => {
      const result = await executeTaskOperation(
        () => service.deletePlan(id),
        'task.error.deleteFailed',
      );
      unwrap(result);
      return id;
    },
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSuccess: (id, _vars, context) => {
      removeTaskPlanFromCache(
        runtime.queryClient,
        context!.identityScope,
        id,
        taskHost.taskPlanQueryKeys,
      );
      toast.success(t('task.error.deleteSuccess'));
    },
    onSettled: (_data, _error, id, context) => {
      void runtime.dispatcher.invalidate({
        target: 'task-plan',
        identityScope: context!.identityScope,
        source: 'mutation',
        entityId: id,
      });
    },
  });

  // P1-2: batch delete captures identityScope per invocation at mutation begin — the wrapper
  // resolves it into the variables — and mutationFn/onSettled read only that invocation's own
  // variables. No shared state, so concurrent batches with different identities cannot overwrite
  // each other's scope between begin and execution; execution never re-resolves the scope.
  const deletePlans = useMutation({
    mutationFn: async ({
      ids,
      identityScope,
    }: {
      ids: readonly string[];
      identityScope: string;
    }) => {
      let deleted = 0;
      for (const id of ids) {
        const result = await executeTaskOperation(
          () => service.deletePlan(id),
          'task.error.deleteFailed',
        );
        unwrap(result); // first failure stops the batch (partial success preserved)
        removeTaskPlanFromCache(runtime.queryClient, identityScope, id, taskHost.taskPlanQueryKeys);
        deleted++;
      }
      return deleted;
    },
    onMutate: ({ identityScope }) => ({ identityScope }),
    onSettled: (_data, _error, _ids, context) => {
      void runtime.dispatcher.invalidate({
        target: 'task-plan',
        identityScope: context!.identityScope,
        source: 'mutation',
      });
    },
  });

  function createStatusMutation(
    operation: (id: string) => Promise<Result<TaskPlanClientDTO>>,
    fallbackKey: string,
    successKey: string,
    optimisticStatus: TaskPlanClientDTO['status'],
  ) {
    return useMutation({
      mutationFn: async (id: string) => {
        const result = await executeTaskOperation(() => operation(id), fallbackKey);
        return unwrap(result);
      },
      onMutate: async (id) => {
        const identityScope = resolveIdentityScope();
        await runtime.queryClient.cancelQueries({
          queryKey: taskHost.taskPlanQueryKeys.identity(identityScope),
        });
        const snapshot = snapshotTaskPlanCache(
          runtime.queryClient,
          identityScope,
          taskHost.taskPlanQueryKeys,
        );
        // Derive the status patch from a complete cached projection; never a bare {id,status}.
        // 用完整缓存投影派生 status patch，绝不用残缺的 {id,status} DTO（P1-1）。
        const cached = getTaskPlanFromCache(
          runtime.queryClient,
          identityScope,
          id,
          taskHost.taskPlanQueryKeys,
        );
        if (cached) {
          patchTaskPlanEverywhere(
            runtime.queryClient,
            identityScope,
            {
              ...cached,
              status: optimisticStatus,
              updatedAt: Date.now(),
            },
            taskHost.taskPlanQueryKeys,
          );
        }
        return { snapshot, identityScope };
      },
      onError: (_error, _id, context) => {
        if (context?.snapshot) {
          restoreTaskPlanSnapshot(
            runtime.queryClient,
            context!.identityScope,
            context.snapshot,
            taskHost.taskPlanQueryKeys,
          );
        }
      },
      onSuccess: (dto, _id, context) => {
        patchTaskPlanEverywhere(
          runtime.queryClient,
          context!.identityScope,
          dto,
          taskHost.taskPlanQueryKeys,
        );
        toast.success(t(successKey));
      },
      onSettled: (_data, _error, id, context) => {
        void runtime.dispatcher.invalidate({
          target: 'task-plan',
          identityScope: context!.identityScope,
          source: 'mutation',
          entityId: id,
        });
      },
    });
  }

  const activatePlan = createStatusMutation(
    (id) => service.activatePlan(id),
    'task.error.activateFailed',
    'task.error.activateSuccess',
    'Active',
  );
  const pausePlan = createStatusMutation(
    (id) => service.pausePlan(id),
    'task.error.pauseFailed',
    'task.error.pauseSuccess',
    'Paused',
  );
  function createServerConfirmedPlanMutation(
    operation: (id: string) => Promise<Result<TaskPlanClientDTO>>,
    fallbackKey: string,
    successKey: string,
  ) {
    return useMutation({
      mutationFn: async (id: string) => {
        const result = await executeTaskOperation(() => operation(id), fallbackKey);
        return unwrap(result);
      },
      onMutate: () => ({ identityScope: resolveIdentityScope() }),
      onSuccess: (dto, _id, context) => {
        patchTaskPlanEverywhere(
          runtime.queryClient,
          context!.identityScope,
          dto,
          taskHost.taskPlanQueryKeys,
        );
        toast.success(t(successKey));
      },
      onSettled: (_data, _error, id, context) => {
        void runtime.dispatcher.invalidate({
          target: 'task-plan',
          identityScope: context!.identityScope,
          source: 'mutation',
          entityId: id,
        });
      },
    });
  }

  // Archive remains a compatibility operation, but it must never fake a lifecycle
  // transition in client state. Only the server-confirmed projection is applied.
  const archivePlan = createServerConfirmedPlanMutation(
    (id) => service.archivePlan(id),
    'task.error.archiveFailed',
    'task.error.archiveSuccess',
  );
  const abandonPlan = createServerConfirmedPlanMutation(
    (id) => service.abandonPlan(id),
    'task.error.abandonFailed',
    'task.error.abandonSuccess',
  );

  // 视图兼容的 safe wrappers：失败返回 null/false（错误已由 onError/toast 报告），成功返回结果。
  // View-compatible safe wrappers: null/false on failure, resolved data on success.
  async function createPlanSafe(
    req: CreateTaskPlanReq,
    feedbackIntent: CreatePlanFeedbackIntent = 'plan',
  ) {
    try {
      return await createPlan.mutateAsync({ req, feedbackIntent });
    } catch {
      return null;
    }
  }

  async function updatePlanSafe(id: string, req: UpdateTaskPlanReq) {
    try {
      return await updatePlan.mutateAsync({ id, req });
    } catch {
      return null;
    }
  }

  async function deletePlanSafe(id: string): Promise<boolean> {
    try {
      await deletePlan.mutateAsync(id);
      return true;
    } catch {
      return false;
    }
  }

  async function deletePlansSafe(ids: readonly string[]): Promise<boolean> {
    if (ids.length === 0) return true;
    try {
      await deletePlans.mutateAsync({ ids, identityScope: resolveIdentityScope() });
      return true;
    } catch {
      return false;
    }
  }

  async function statusSafe(mutation: typeof activatePlan, id: string) {
    try {
      return await mutation.mutateAsync(id);
    } catch {
      return null;
    }
  }

  async function abandonPlanSafe(id: string) {
    try {
      return await abandonPlan.mutateAsync(id);
    } catch {
      return null;
    }
  }

  return {
    // Raw mutations (optimistic lifecycle; used by tests / advanced callers).
    createPlan,
    updatePlan,
    deletePlan,
    deletePlans,
    activatePlan,
    pausePlan,
    archivePlan,
    abandonPlan,
    // View-compatible safe wrappers.
    createPlanSafe,
    updatePlanSafe,
    deletePlanSafe,
    deletePlansSafe,
    activatePlanSafe: (id: string) => statusSafe(activatePlan, id),
    pausePlanSafe: (id: string) => statusSafe(pausePlan, id),
    archivePlanSafe: (id: string) => archivePlan.mutateAsync(id).catch(() => null),
    abandonPlanSafe,
    isSaving: computed(
      () =>
        createPlan.isPending.value ||
        updatePlan.isPending.value ||
        deletePlan.isPending.value ||
        deletePlans.isPending.value ||
        activatePlan.isPending.value ||
        pausePlan.isPending.value ||
        archivePlan.isPending.value ||
        abandonPlan.isPending.value,
    ),
  };
}
