<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '../../../lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <!-- `min-w-0` is the grid/flex-item default: a card inside a `minmax(0,1fr)`
       track or a flex column must never size itself to its content width and
       push the page into a horizontal scroll (2027-01 mobile X-axis scroll). -->
  <div :class="cn('min-w-0 rounded-lg border bg-card text-card-foreground shadow', props.class)">
    <slot />
  </div>
</template>
