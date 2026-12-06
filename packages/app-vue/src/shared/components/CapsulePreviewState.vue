<script setup lang="ts">
import { computed, type Component } from 'vue';
import { Inbox, Info } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    kind: 'loading' | 'error' | 'empty' | 'info';
    icon?: Component;
    layout?: 'auto' | 'stack' | 'center';
  }>(),
  {
    layout: 'auto',
  },
);

const resolvedLayout = computed(() => {
  if (props.layout !== 'auto') return props.layout;
  return props.kind === 'loading' ? 'stack' : 'center';
});

const stateClass = computed(() =>
  resolvedLayout.value === 'stack'
    ? 'space-y-1.5 py-3'
    : 'flex min-h-32 flex-col items-center justify-center gap-2 px-3 py-6 text-center text-xs font-normal leading-5 text-muted-foreground',
);

const role = computed(() => {
  if (props.kind === 'error') return 'alert';
  return 'status';
});
</script>

<template>
  <div
    :class="stateClass"
    :role="role"
    :aria-busy="kind === 'loading' ? 'true' : undefined"
    :data-capsule-preview-state="kind"
  >
    <component
      v-if="kind === 'empty' || kind === 'info'"
      :is="icon ?? (kind === 'info' ? Info : Inbox)"
      class="h-6 w-6 shrink-0 text-muted-foreground/45"
      aria-hidden="true"
      data-capsule-state-icon
    />
    <slot />
  </div>
</template>
