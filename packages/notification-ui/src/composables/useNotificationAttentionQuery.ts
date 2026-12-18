import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useNotificationUiHost } from '../notification-ui-host';
import { nextAttentionRefresh } from './notificationAttentionRefresh';

/** All notification surfaces share this identity-wide owner-derived count. */
export function useNotificationAttentionQuery() {
  const notificationHost = useNotificationUiHost();
  const service = notificationHost.useStrictInject(
    notificationHost.NOTIFICATION_SERVICE_KEY,
    'NotificationService',
  );
  const resolveIdentityScope = notificationHost.useServerStateIdentityScope();
  const query = useQuery(() => ({
    queryKey: notificationHost.notificationQueryKeys.attention(resolveIdentityScope()),
    queryFn: () => notificationHost.resultQueryFn(() => service.getAttentionCount())(),
    enabled: !!resolveIdentityScope(),
    retry: (count, error) =>
      ![
        'UNAUTHORIZED',
        'FORBIDDEN',
        'EAG_UNAUTHORIZED',
        'EAG_FORBIDDEN',
        'BAD_REQUEST',
        'NOT_FOUND',
        'CONFLICT',
        'VALIDATION_ERROR',
      ].includes(String((error as { code?: string }).code)) && count < 3,
    staleTime: notificationHost.NOTIFICATION_STALE_TIME_MS,
    refetchInterval: (state) => nextAttentionRefresh(state.state.data?.nextAttentionAt),
    refetchIntervalInBackground: true,
  }));
  return {
    query,
    attentionCount: computed(() => query.data.value?.count ?? 0),
    hasAttention: computed(() => (query.data.value?.count ?? 0) > 0),
    refetch: query.refetch,
  };
}
