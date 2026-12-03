<template>
  <div
    class="notification-row grid min-w-0 rounded-md transition-colors hover:bg-[hsl(var(--hover)/0.42)] focus-within:bg-[hsl(var(--hover)/0.42)]"
    :class="density === 'compact' ? 'px-2 py-1.5' : 'px-3 py-3 sm:px-4'"
    :data-attention-state="pending ? 'pending' : waiting ? 'waiting' : 'inactive'"
    :data-menu-open="menuOpen"
  >
    <button
      type="button"
      :data-keyboard-item="String(notification.id)"
      data-testid="notification-item"
      :data-notification-id="notification.id"
      :data-read-state="notification.isRead ? 'read' : 'unread'"
      :data-notification-type="notification.type"
      :data-density="density === 'compact' ? 'compact' : 'normal'"
      class="col-start-1 row-start-1 flex w-full min-w-0 items-start gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :aria-label="notification.isRead ? notification.title : `未读：${notification.title}`"
      @click="$emit('click', notification)"
    >
      <span class="mt-2 flex w-2 shrink-0 justify-center" aria-hidden="true">
        <span v-if="!notification.isRead" class="size-1.5 rounded-full bg-primary" />
      </span>
      <div
        v-if="density !== 'compact'"
        :class="[
          'flex size-8 shrink-0 items-center justify-center rounded-lg',
          typeColorClass,
          emphasized ? '' : 'opacity-70',
        ]"
      >
        <component :is="typeIcon" class="size-4" aria-hidden="true" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="flex h-7 min-w-0 items-center gap-2">
          <span
            :class="[
              'min-w-0 flex-1 truncate text-[13px] leading-5',
              !notification.isRead
                ? 'font-semibold text-foreground'
                : emphasized
                  ? 'font-normal text-foreground'
                  : 'font-normal text-muted-foreground',
            ]"
            >{{ notification.title }}</span
          >
          <Badge
            v-if="
              notification.importance === ImportanceLevel.Vital ||
              notification.importance === ImportanceLevel.Important
            "
            :variant="priorityVariant"
            class="h-4 shrink-0 px-1.5 py-0 text-[10px]"
            >{{ priorityText }}</Badge
          >
          <time
            data-testid="notification-time"
            :class="[
              'notification-time ml-auto max-w-36 shrink-0 truncate text-right text-[11px] tabular-nums text-[hsl(var(--foreground-subtle))]',
              hasHeaderActions ? 'notification-time--replaceable min-w-16' : '',
            ]"
            :datetime="new Date(notification.createdAt).toISOString()"
            >{{ timeDisplay }}</time
          >
        </div>
        <p
          :class="[
            'mt-0.5 line-clamp-2 text-[12px] leading-5',
            emphasized ? 'text-muted-foreground' : 'text-[hsl(var(--foreground-subtle))]',
          ]"
        >
          {{ notification.content }}
        </p>
        <div
          class="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
        >
          <span v-if="density !== 'compact'">{{ sourceLabel }}</span>
          <span v-if="waiting" class="text-[hsl(var(--foreground-muted))]">{{
            t('notification.item.remindAt', { time: reminderTime })
          }}</span>
          <span v-else-if="pending" class="text-primary">{{
            notification.isRead ? '已读仍待处理' : t('notification.filter.attention')
          }}</span>
          <span
            v-if="hasExternalDestination && density !== 'compact'"
            class="inline-flex items-center gap-0.5"
            >{{ t('notification.action.openRelated') }}<ArrowUpRight class="size-3"
          /></span>
        </div>
      </div>
    </button>
    <div
      v-if="hasHeaderActions"
      class="notification-header-actions col-start-1 row-start-1 z-10 flex h-7 shrink-0 items-center gap-1 self-start justify-self-end"
      data-testid="notification-header-actions"
    >
      <NotificationQuickActions
        :notification="notification"
        :test-id-prefix="testIdPrefix"
        :actions-test-id="actionsTestId"
        @execute-action="emit('execute-action', $event)"
        @menu-open="menuOpen = $event"
      />
      <Button
        v-if="showMarkRead"
        type="button"
        variant="ghost"
        size="icon"
        class="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        :aria-label="t('notification.action.markRead')"
        :title="t('notification.action.markRead')"
        data-testid="notification-mark-read"
        @click="emit('mark-read', notification.id)"
        ><Eye class="size-4" aria-hidden="true"
      /></Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Badge, Button } from '@memoflow/ui-vue-shadcn';
import NotificationQuickActions from './NotificationQuickActions.vue';
import {
  Info,
  CheckCircle2,
  Target,
  BellRing,
  CalendarClock,
  Bell,
  Eye,
  ArrowUpRight,
} from '@lucide/vue';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import { presentNotification } from '../presentation/notification-presentation';
import { hasNotificationExternalDestination } from '../notification-destination';
import { notificationUiHost, type NotificationSemanticTone } from '../notification-ui-host';

const formatProductRelative = (value: number | null | undefined): string =>
  notificationUiHost.formatProductRelative(value);
const semanticToneSurfaceClass = (tone: NotificationSemanticTone): string =>
  notificationUiHost.semanticToneSurfaceClass(tone);

interface Props {
  notification: NotificationClientDTO;
  density?: 'normal' | 'compact';
  testIdPrefix?: string;
  actionsTestId?: string;
}

const props = withDefaults(defineProps<Props>(), { density: 'normal' });

const { t } = useI18n();
const presentation = computed(() => presentNotification(props.notification, t));
const hasExternalDestination = computed(() =>
  hasNotificationExternalDestination(props.notification),
);

const emit = defineEmits<{
  click: [notification: NotificationClientDTO];
  'mark-read': [id: string];
  'execute-action': [
    input: {
      notificationId: string;
      actionKey: string;
      snoozeDurationMs?: number;
    },
  ];
}>();

// Read and action state are independent. Server-projected owner actions are authoritative.
const hasOwnerActions = computed(
  () => props.notification.actions?.some((action) => action.kind === 'owner-command') ?? false,
);
const pending = computed(() => props.notification.needsAttention === true && hasOwnerActions.value);
const waiting = computed(
  () =>
    props.notification.nextAttentionAt != null && props.notification.nextAttentionAt > Date.now(),
);
// Business actions take precedence over read management, including deferred work.
const showMarkRead = computed(
  () => !props.notification.isRead && !hasOwnerActions.value && !waiting.value,
);
const hasHeaderActions = computed(() => hasOwnerActions.value || showMarkRead.value);
const menuOpen = ref(false);
watch(hasHeaderActions, (hasActions) => {
  if (!hasActions) menuOpen.value = false;
});
const emphasized = computed(() => !props.notification.isRead || pending.value);
const sourceLabel = computed(
  () => presentation.value.relatedEntityLabel ?? presentation.value.workflowLabel,
);
const reminderTime = computed(() =>
  props.notification.nextAttentionAt == null
    ? ''
    : new Date(props.notification.nextAttentionAt).toLocaleString(undefined, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
);

const categoryIconMap: Record<ReturnType<typeof presentNotification>['categoryToken'], unknown> = {
  account: Info,
  general: Bell,
  goal: Target,
  reminder: BellRing,
  schedule: CalendarClock,
  system: Info,
  task: CheckCircle2,
};

const typeIcon = computed(() => categoryIconMap[presentation.value.categoryToken]);
const typeColorClass = computed(() => semanticToneSurfaceClass(presentation.value.tone));

const priorityVariant = computed(() => {
  switch (props.notification.importance) {
    case ImportanceLevel.Vital:
    case ImportanceLevel.Important:
      return 'destructive';
    case ImportanceLevel.Moderate:
      return 'secondary';
    default:
      return 'outline';
  }
});

const priorityText = computed(() => {
  switch (props.notification.importance) {
    case ImportanceLevel.Vital:
      return t('notification.item.priorityVital');
    case ImportanceLevel.Important:
      return t('notification.item.priorityImportant');
    default:
      return '';
  }
});

const timeDisplay = computed(() => {
  try {
    return formatProductRelative(props.notification.createdAt);
  } catch {
    return props.notification.createdAt;
  }
});
</script>

<style scoped>
/* Same grid cell and header height for time and actions; no reflow on hover. */
.notification-header-actions {
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}
.notification-time--replaceable {
  transition: opacity 120ms ease;
}
.notification-row:hover .notification-header-actions,
.notification-row:focus-within .notification-header-actions,
.notification-row[data-menu-open='true'] .notification-header-actions {
  opacity: 1;
  pointer-events: auto;
}
.notification-row:hover .notification-time--replaceable,
.notification-row:focus-within .notification-time--replaceable,
.notification-row[data-menu-open='true'] .notification-time--replaceable {
  opacity: 0;
}
@media (hover: none) {
  .notification-header-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .notification-time--replaceable {
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .notification-header-actions,
  .notification-time--replaceable {
    transition: none;
  }
}
</style>
