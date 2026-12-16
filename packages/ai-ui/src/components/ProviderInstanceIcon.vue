<script setup lang="ts">
// Vue translation of the overlapping tab in T3's ProviderInstanceIcon.tsx (e783df705).
import { computed } from 'vue';
import AgentDriverIcon from './AgentDriverIcon.vue';
import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
  providerInstanceTabMetrics,
} from '../t3-parity/provider-instance-display';

const props = defineProps<{
  driverKind: string;
  displayName: string;
  accentColor?: string | undefined;
  showBadge?: boolean;
  size?: 'default' | 'compact';
}>();
const accentColor = computed(() => normalizeProviderAccentColor(props.accentColor));
const accentStyle = computed(() =>
  accentColor.value
    ? {
        '--provider-accent': accentColor.value,
        '--provider-accent-foreground': providerAccentForegroundColor(accentColor.value),
      }
    : undefined,
);
const compact = computed(() => props.size === 'compact');
const tabStyle = computed(() => {
  const tab = providerInstanceTabMetrics(compact.value ? 14 : 20);
  const rem = (px: number) => `${px / 16}rem`;
  return {
    height: rem(tab.height),
    padding: `0 ${rem(compact.value ? 2.5 : tab.paddingHorizontal)}`,
    borderRadius: rem(tab.borderRadius),
    fontSize: rem(tab.fontSize),
    boxShadow: `0 0 0 ${rem(tab.ring)} hsl(var(--card))`,
    background: accentColor.value
      ? 'var(--provider-accent)'
      : 'color-mix(in srgb, hsl(var(--foreground)) 24%, hsl(var(--background)))',
    color: accentColor.value ? 'var(--provider-accent-foreground)' : 'hsl(var(--foreground))',
    right: rem(compact.value ? -5 : -2),
    bottom: rem(-4),
  };
});
</script>

<template>
  <span
    class="relative isolate z-30 inline-flex shrink-0 items-center justify-center overflow-visible"
    :class="compact ? 'size-5' : 'size-6'"
    :style="accentStyle"
    :data-provider-accent-color="accentColor"
    aria-hidden="true"
  >
    <AgentDriverIcon
      :driver="driverKind"
      :class="compact ? 'size-4 text-foreground/80' : 'size-5'"
    />
    <span
      v-if="showBadge"
      class="pointer-events-none absolute z-30 flex shrink-0 items-center justify-center font-bold leading-none tracking-wide"
      :style="tabStyle"
      data-provider-instance-badge
      >{{ providerInstanceInitials(displayName) }}</span
    >
  </span>
</template>
