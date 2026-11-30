<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Clock3 } from '@lucide/vue';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  Input,
} from '@memoflow/ui-vue-shadcn';
import type {
  NotificationActionIntent,
  NotificationClientDTO,
  ExecuteNotificationActionReq,
} from '@memoflow/notification-contracts';
const props = withDefaults(
  defineProps<{
    notification: NotificationClientDTO;
    testIdPrefix?: string;
    actionsTestId?: string;
  }>(),
  {
    testIdPrefix: 'notification-action',
    actionsTestId: 'notification-quick-actions',
  },
);
const emit = defineEmits<{
  'execute-action': [input: ExecuteNotificationActionReq];
  'menu-open': [open: boolean];
}>();
const { t, te } = useI18n();
const ownerActions = computed(() =>
  (props.notification.actions ?? []).filter(
    (action): action is Extract<NotificationActionIntent, { kind: 'owner-command' }> =>
      action.kind === 'owner-command',
  ),
);
const snoozeAction = computed(() =>
  ownerActions.value.find((action) => action.commandKey === 'routine.snooze'),
);
// Keep one primary business action and one optional snooze action.
const primaryAction = computed(
  () =>
    ownerActions.value.find((action) => action.commandKey === 'routine.complete') ??
    ownerActions.value.find((action) => action.commandKey !== 'routine.snooze'),
);
const menuOpen = ref(false);
const customSnoozeOpen = ref(false);
watch(
  () => menuOpen.value || customSnoozeOpen.value,
  (open) => emit('menu-open', open),
);
watch(snoozeAction, (action) => {
  if (!action) {
    menuOpen.value = false;
    customSnoozeOpen.value = false;
  }
});
const customMinutes = ref(10);
const snoozeOptions = [
  { minutes: 5, label: 'notification.action.snooze5m' },
  { minutes: 10, label: 'notification.action.snooze10m' },
  { minutes: 30, label: 'notification.action.snooze30m' },
  { minutes: 60, label: 'notification.action.snooze1h' },
];
function snooze(minutes: number) {
  if (!snoozeAction.value || !Number.isInteger(minutes) || minutes < 1 || minutes > 525600) return;
  emit('execute-action', {
    notificationId: props.notification.id,
    actionKey: snoozeAction.value.actionKey,
    snoozeDurationMs: minutes * 60_000,
  });
}

function actionLabel(action: NotificationActionIntent): string {
  if (te(action.labelKey)) return t(action.labelKey);
  if (action.actionKey === 'complete') return t('notification.action.complete');
  if (action.actionKey.startsWith('snooze')) return t('notification.action.snooze');
  return action.actionKey;
}
</script>
<template>
  <div
    v-if="primaryAction || snoozeAction"
    class="flex shrink-0 items-center gap-1"
    :data-testid="actionsTestId"
  >
    <DropdownMenu v-if="snoozeAction" v-model:open="menuOpen" :modal="false">
      <DropdownMenuTrigger as-child>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          :aria-label="t('notification.action.snooze')"
          :title="t('notification.action.snooze')"
          :data-testid="`${testIdPrefix}-${snoozeAction.actionKey}`"
        >
          <Clock3 class="size-4" aria-hidden="true" />
          <span class="sr-only">{{ t('notification.action.snooze') }}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          v-for="option in snoozeOptions"
          :key="option.minutes"
          :data-testid="`notification-snooze-${option.minutes}`"
          @select="snooze(option.minutes)"
        >
          {{ t(option.label) }}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="notification-snooze-custom"
          @select="customSnoozeOpen = true"
        >
          {{ t('notification.action.snoozeCustom') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Button
      v-if="primaryAction"
      type="button"
      variant="ghost"
      size="icon"
      class="size-7 shrink-0 text-muted-foreground hover:text-foreground"
      :aria-label="actionLabel(primaryAction)"
      :title="actionLabel(primaryAction)"
      :data-testid="`${testIdPrefix}-${primaryAction.actionKey}`"
      @click.stop="
        emit('execute-action', {
          notificationId: notification.id,
          actionKey: primaryAction.actionKey,
        })
      "
    >
      <Check class="size-4" aria-hidden="true" />
      <span class="sr-only">{{ actionLabel(primaryAction) }}</span>
    </Button>
  </div>
  <Dialog v-model:open="customSnoozeOpen"
    ><DialogContent
      ><DialogHeader
        ><DialogTitle>{{ t('notification.action.snoozeCustom') }}</DialogTitle></DialogHeader
      >
      <div class="flex items-center gap-2">
        <Input
          :model-value="customMinutes"
          type="number"
          min="1"
          max="525600"
          class="h-auto w-24 rounded px-2 py-1 text-xs"
          :aria-label="t('notification.action.snoozeMinutes')"
          @update:model-value="customMinutes = Number($event)"
        />
        <Button
          size="sm"
          :disabled="
            !Number.isInteger(customMinutes) || customMinutes < 1 || customMinutes > 525600
          "
          data-testid="notification-snooze-apply"
          @click="
            snooze(customMinutes);
            customSnoozeOpen = false;
          "
        >
          {{ t('notification.action.snoozeApply') }}
        </Button>
      </div></DialogContent
    ></Dialog
  >
</template>
