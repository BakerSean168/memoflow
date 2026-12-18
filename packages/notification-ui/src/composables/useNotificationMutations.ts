/**
 * useNotificationMutations — Notification server-state mutations (pilot authority).
 *
 * 全部 mutation 只操作 Query Cache（plan §3.4）：
 * - markAsRead：**不 speculative**；成功后用 server-returned DTO patch 已缓存
 *   list/detail，且仅在 cache 能证明原 item unread 时安全调整 count（不低于 0）；
 * - markAllAsRead / cleanupResolved：不 optimistic，成功后在 dispatcher 失效 identity root；
 * - onSettled 一律经 dispatcher invalidate（组件不再手动 refresh）。
 * 网络失败（HTTP/IPC）经 runtime 的 `networkMode: 'always'` + `retry:0` 立即进入 onError。
 */
import { toast } from 'vue-sonner';
import { computed } from 'vue';
import { useMutation } from '@tanstack/vue-query';
import { useI18n } from 'vue-i18n';
import { unwrap } from '@memoflow/transport-contracts';
import { useNotificationUiHost } from '../notification-ui-host';
import {
  adjustUnreadCount,
  findNotificationInCache,
  patchNotificationFromServer,
} from './notificationCache';

/**
 * Create the Notification mutation set (mark read / mark all / execute action / cleanup resolved).
 * 创建通知 mutation 集合（已读/全部已读/执行操作/清理已处理）。
 */
export function useNotificationMutations() {
  const notificationHost = useNotificationUiHost();
  const service = notificationHost.useStrictInject(
    notificationHost.NOTIFICATION_SERVICE_KEY,
    'NotificationService',
  );
  const runtime = notificationHost.useServerStateRuntime();
  const resolveIdentityScope = notificationHost.useServerStateIdentityScope();
  const { t } = useI18n();

  // 与基线一致：Notification Pinia 不再持有 server error 字段，错误走 i18n 翻译 + console 报告。
  const handleError = notificationHost.createComposableHandleError({
    t,
    setError: () => {},
  });

  const markAsRead = useMutation({
    mutationFn: async (id: string) => unwrap(await service.markAsRead(id)),
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSuccess: (dto, _vars, context) => {
      const identityScope = context!.identityScope;
      const cached = findNotificationInCache(
        runtime.queryClient,
        identityScope,
        dto.id,
        notificationHost.notificationQueryKeys,
      );
      patchNotificationFromServer(
        runtime.queryClient,
        identityScope,
        dto,
        notificationHost.notificationQueryKeys,
      );
      if (dto.isRead && cached && !cached.isRead) {
        adjustUnreadCount(
          runtime.queryClient,
          identityScope,
          -1,
          notificationHost.notificationQueryKeys,
        );
      }
    },
    onSettled: (_data, error, id, context) => {
      if (error) handleError(error, 'notification.error.markReadFailed');
      void runtime.dispatcher.invalidate({
        target: 'notification',
        identityScope: context!.identityScope,
        source: 'mutation',
        entityId: id,
      });
    },
  });

  const markAllAsRead = useMutation({
    mutationFn: async () => unwrap(await service.markAllAsRead()),
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSettled: (_data, error, _vars, context) => {
      if (error) handleError(error, 'notification.error.markAllReadFailed');
      void runtime.dispatcher.invalidate({
        target: 'notification',
        identityScope: context!.identityScope,
        source: 'mutation',
      });
    },
  });

  const executeAction = useMutation({
    mutationFn: async (input: {
      notificationId: string;
      actionKey: string;
      snoozeDurationMs?: number;
    }) => unwrap(await service.executeAction(input)),
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSettled: (_data, error, input, context) => {
      if (error) {
        handleError(error, 'notification.error.actionFailed');
        toast.error(t('notification.error.actionFailed'));
      }
      void runtime.dispatcher.invalidate({
        target: 'notification',
        identityScope: context!.identityScope,
        source: 'mutation',
        entityId: input.notificationId,
      });
      // Routine owner-commands can change the next durable Elapsed schedule.
      // The server owns that reconciliation; client only refreshes Notification fact state.
    },
  });

  const cleanupResolved = useMutation({
    mutationFn: async () => unwrap(await service.cleanupResolvedNotifications()),
    onMutate: () => ({ identityScope: resolveIdentityScope() }),
    onSettled: (_data, error, _vars, context) => {
      if (error) handleError(error, 'notification.error.cleanupFailed');
      void runtime.dispatcher.invalidate({
        target: 'notification',
        identityScope: context!.identityScope,
        source: 'mutation',
      });
    },
  });

  return {
    cleanupResolved,
    markAsRead,
    markAllAsRead,
    executeAction,
    isMutating: computed(
      () =>
        cleanupResolved.isPending.value ||
        markAsRead.isPending.value ||
        markAllAsRead.isPending.value ||
        executeAction.isPending.value,
    ),
  };
}
