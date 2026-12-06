<script setup lang="ts">
import { computed, type Component } from 'vue';
import { AlertCircle, AlertTriangle, Inbox, Info, LoaderCircle } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    kind: 'loading' | 'error' | 'empty' | 'info' | 'refreshing' | 'warning';
    icon?: Component;
    layout?: 'auto' | 'stack' | 'center' | 'inline';
  }>(),
  {
    layout: 'auto',
  },
);

const resolvedLayout = computed(() => {
  if (props.layout !== 'auto') return props.layout;
  if (props.kind === 'loading') return 'stack';
  return props.kind === 'refreshing' || props.kind === 'warning' ? 'inline' : 'center';
});

const stateClass = computed(() => {
  if (resolvedLayout.value === 'stack') return 'space-y-1.5 py-3';
  if (resolvedLayout.value === 'inline')
    return 'flex items-center gap-2 px-2 py-2 text-xs font-normal leading-5 text-muted-foreground';
  return 'flex min-h-32 flex-col items-center justify-center gap-2 px-3 py-6 text-center text-xs font-normal leading-5 text-muted-foreground';
});
const stateIcons = {
  error: AlertCircle,
  warning: AlertTriangle,
  refreshing: LoaderCircle,
  info: Info,
  empty: Inbox,
};
const stateIcon = computed(
  () => props.icon ?? (props.kind === 'loading' ? undefined : stateIcons[props.kind]),
);

const role = computed(() => {
  if (props.kind === 'error' || props.kind === 'warning') return 'alert';
  return 'status';
});
</script>

<template>
  <div
    class="min-w-0 [overflow-wrap:anywhere]"
    :class="stateClass"
    :role="role"
    :aria-busy="kind === 'loading' || kind === 'refreshing' ? 'true' : undefined"
    :data-capsule-preview-state="kind"
  >
    <component
      v-if="kind !== 'loading'"
      :is="stateIcon"
      :class="[
        resolvedLayout === 'inline' ? 'h-4 w-4' : 'h-6 w-6',
        kind === 'refreshing' ? 'animate-spin motion-reduce:animate-none' : '',
        kind === 'error' ? 'text-destructive/70' : 'text-muted-foreground/45',
      ]"
      class="shrink-0"
      aria-hidden="true"
      data-capsule-state-icon
    />
    <slot>
      <template v-if="kind === 'loading'">
        <div
          v-for="index in 4"
          :key="index"
          class="h-10 animate-pulse rounded-lg bg-muted/60 motion-reduce:animate-none"
          aria-hidden="true"
        />
      </template>
    </slot>
  </div>
</template>
