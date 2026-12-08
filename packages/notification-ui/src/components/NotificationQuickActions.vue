<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check } from '@lucide/vue';
import { Button, SnoozeMenu } from '@memoflow/ui-vue-shadcn';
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
    <SnoozeMenu
      v-if="snoozeAction"
      :test-id="`${testIdPrefix}-${snoozeAction.actionKey}`"
      @menu-open="emit('menu-open', $event)"
      @snooze="
        emit('execute-action', {
          notificationId: notification.id,
          actionKey: snoozeAction.actionKey,
          snoozeDurationMs: $event,
        })
      "
    />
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
</template>
