<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Clock3 } from '@lucide/vue';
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
} from '../../../index';
withDefaults(defineProps<{ testId?: string; disabled?: boolean }>(), { testId: 'snooze-trigger' });
const emit = defineEmits<{ snooze: [durationMs: number]; 'menu-open': [open: boolean] }>();
const { t } = useI18n();
const menuOpen = ref(false);
const customSnoozeOpen = ref(false);
watch(
  () => menuOpen.value || customSnoozeOpen.value,
  (open) => emit('menu-open', open),
);
const customMinutes = ref(10);
const snoozeOptions = [
  { minutes: 5, label: 'notification.action.snooze5m' },
  { minutes: 10, label: 'notification.action.snooze10m' },
  { minutes: 30, label: 'notification.action.snooze30m' },
  { minutes: 60, label: 'notification.action.snooze1h' },
];
function snooze(minutes: number) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) return;
  emit('snooze', minutes * 60_000);
}
</script>
<template>
  <div v-bind="$attrs">
    <DropdownMenu v-model:open="menuOpen" :modal="false">
      <DropdownMenuTrigger as-child>
        <Button
          type="button"
          :disabled="disabled"
          variant="ghost"
          size="icon"
          class="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          :aria-label="t('notification.action.snooze')"
          :title="t('notification.action.snooze')"
          :data-testid="testId"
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
  </div>
</template>
