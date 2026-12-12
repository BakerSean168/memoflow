<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { AnimatedNumber } from '@memoflow/ui-vue-shadcn';

/**
 * Numeric module-capsule badge.
 *
 * Number only, no circle behind it: the digits themselves carry the tier
 * color, set in a cartoon-bold weight at a larger size. The severity ramp
 * reuses the existing semantic text tokens:
 *   1–3 success (green) · 4–6 primary (amber) · 7–9 warning (orange) · ≥10 destructive (red).
 * Zero counts use the neutral muted token.
 * The badge keeps a fixed two-digit width (`min-w-[2ch]`) with left-aligned
 * digits, so a one-digit count shares the left edge of a two-digit count
 * instead of drifting toward the next capsule; `99+` grows leftward because
 * the badge is right-anchored.
 * Each token is darker in light mode and lighter in dark mode, so the same
 * hue stays readable against either background.
 */
const props = defineProps<{
  id: string;
  label: string;
  count: number;
}>();

const { t } = useI18n();

const tierClass = computed(() => {
  if (props.count === 0) return 'text-muted-foreground';
  if (props.count >= 10) return 'text-destructive';
  if (props.count >= 7) return 'text-warning';
  if (props.count >= 4) return 'text-primary';
  return 'text-success';
});

const isOverflow = computed(() => props.count > 99);
</script>

<template>
  <span
    class="min-w-[2ch] text-left text-[13px] font-black leading-none tabular-nums"
    :class="tierClass"
    :data-testid="`capsule-badge-${id}`"
    role="img"
    :aria-label="t('shell.moduleWithCount', { name: label, count })"
    ><template v-if="isOverflow">99+</template><AnimatedNumber v-else :value="count"
  /></span>
</template>
