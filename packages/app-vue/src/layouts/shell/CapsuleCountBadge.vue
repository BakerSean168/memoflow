<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

/**
 * Numeric module-capsule badge.
 *
 * Same circle/size vocabulary as the notification attention badge, with a
 * severity ramp built from existing semantic tokens:
 *   1–3 success (green) · 4–6 primary (amber) · 7–9 warning (orange) · ≥10 destructive (red).
 * Zero counts are not rendered by the caller.
 */
const props = defineProps<{
  id: string;
  label: string;
  count: number;
}>();

const { t } = useI18n();

const tierClass = computed(() => {
  if (props.count >= 10) return 'bg-destructive text-destructive-foreground';
  if (props.count >= 7) return 'bg-warning text-warning-foreground';
  if (props.count >= 4) return 'bg-primary text-primary-foreground';
  return 'bg-success text-success-foreground';
});

const display = computed(() => (props.count > 99 ? '99+' : String(props.count)));
</script>

<template>
  <span
    class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums"
    :class="tierClass"
    :data-testid="`capsule-badge-${id}`"
    role="img"
    :aria-label="t('shell.moduleWithCount', { name: label, count })"
    >{{ display }}</span
  >
</template>
