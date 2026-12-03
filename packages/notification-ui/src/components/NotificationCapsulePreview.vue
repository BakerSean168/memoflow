<template>
  <CapsulePreviewShell
    max-height="40rem"
    data-testid="notification-capsule-preview"
    data-capsule-workspace="notification"
  >
    <CapsulePreviewHeader :title="t('notification.drawer.title')">
      <template #badge>
        <span
          class="rounded-full bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-primary"
          data-testid="notification-capsule-attention-count"
        >
          待处理 {{ attentionQuery.isSuccess.value ? attentionCount : '—' }}
        </span>
      </template>
    </CapsulePreviewHeader>

    <p class="text-xs text-muted-foreground">最近 8 条待处理</p>
    <p v-if="attentionQuery.isError.value" class="text-xs">计数暂不可用</p>
    <CapsulePreviewState v-if="isLoading && recentItems.length === 0" kind="loading">
      <div v-for="i in 3" :key="i" class="space-y-1">
        <div class="h-3 w-3/4 animate-pulse rounded bg-muted" />
        <div class="h-2.5 w-1/2 animate-pulse rounded bg-muted" />
      </div>
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="recentItems.length === 0"
      kind="empty"
      data-testid="notification-capsule-empty"
    >
      <p class="text-[11px] text-muted-foreground">
        {{ t('notification.empty') }}
      </p>
    </CapsulePreviewState>

    <ul
      v-else
      class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5"
      data-testid="notification-capsule-list"
    >
      <li
        v-for="item in recentItems"
        :key="item.id"
        class="relative rounded-lg"
        :data-testid="`notification-capsule-item-${item.id}`"
        :data-read-state="item.isRead ? 'read' : 'unread'"
      >
        <NotificationItem
          :notification="item"
          density="compact"
          :test-id-prefix="`notification-capsule-action-${item.id}`"
          :actions-test-id="`notification-capsule-actions-${item.id}`"
          @click="handleItemClick"
          @mark-read="markAsRead.mutateAsync($event)"
          @execute-action="handleExecuteAction(item, $event.actionKey, $event.snoozeDurationMs)"
        />
      </li>
    </ul>
  </CapsulePreviewShell>
</template>

<script setup lang="ts">
/**
 * NotificationCapsulePreview — 通知胶囊预览浮层（UI 重构 V2 §6.5 / §2.2）
 *
 * 承接 V1 铃铛弹层职责：最近 N 条 + 全部已读 + 查看全部（进入完整信箱面板）。
 * 数据走 Query Cache（pilot）：capsule 使用自己的 canonical list key（page 1 + 不同 limit），
 * 不再覆盖共享 list；unread 与 Shell/页面共享同一 key。组件不做 imperative mount refresh，
 * mutation 成功后由 invalidation 收敛。
 */
import NotificationItem from './NotificationItem.vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { notificationUiHost } from '../notification-ui-host';
import { resolveNotificationDestination } from '../notification-destination';
import { useNotificationListQuery } from '../composables/useNotificationListQuery';
import { useNotificationAttentionQuery } from '../composables/useNotificationAttentionQuery';
import { useNotificationMutations } from '../composables/useNotificationMutations';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';

const RECENT_LIMIT = 8;

const CapsulePreviewHeader = notificationUiHost.components.CapsulePreviewHeader;
const CapsulePreviewShell = notificationUiHost.components.CapsulePreviewShell;
const CapsulePreviewState = notificationUiHost.components.CapsulePreviewState;

const emit = defineEmits<{
  navigate: [destination: { path: string; query?: Record<string, string> }];
}>();

const { t } = useI18n();
const { notifications, isLoading } = useNotificationListQuery({
  page: 1,
  limit: RECENT_LIMIT,
  filter: 'attention',
  archiveState: 'active',
});
const { attentionCount, query: attentionQuery } = useNotificationAttentionQuery();
const { markAsRead, executeAction } = useNotificationMutations();

const recentItems = computed(() => notifications.value.slice(0, RECENT_LIMIT));

async function handleExecuteAction(
  item: NotificationClientDTO,
  actionKey: string,
  snoozeDurationMs?: number,
) {
  try {
    const result = await executeAction.mutateAsync({
      notificationId: item.id,
      actionKey,
      ...(snoozeDurationMs == null ? {} : { snoozeDurationMs }),
    });
    if (result.interaction.outcome !== 'accepted') {
      toast.error(t('notification.toast.actionRejected'));
      return;
    }
    if (actionKey === 'complete') {
      toast.success(t('notification.toast.routineCompleted'));
      return;
    }
    if (actionKey.startsWith('snooze')) {
      toast.success(t('notification.toast.routineSnoozed'));
    }
  } catch {
    // useNotificationMutations owns translated error reporting.
  }
}

async function handleItemClick(item: NotificationClientDTO) {
  if (!item.isRead) {
    await markAsRead.mutateAsync(item.id);
  }

  const destination = resolveNotificationDestination(item);
  if (destination.path !== '/notifications') {
    emit('navigate', destination);
  }
}
</script>
