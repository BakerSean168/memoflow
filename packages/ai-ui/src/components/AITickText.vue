<template>
  <span ref="node" />
</template>

<script setup lang="ts">
/**
 * Second-tick label ported from T3 Code's `tickTextContent` (MIT). A running
 * timer writes its label straight into the DOM, so a ticking value never
 * re-renders the timeline or composer around it.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { subscribeVisibleSecondTick } from '../composables/agentActivity';

const props = defineProps<{
  live?: boolean;
  format: (nowMs: number) => string;
}>();

const node = ref<HTMLElement | null>(null);
let unsubscribe: (() => void) | undefined;

function write(nowMs = Date.now()) {
  const element = node.value;
  if (!element) return;
  const text = props.format(nowMs);
  if (element.textContent !== text) element.textContent = text;
}

function sync() {
  unsubscribe?.();
  unsubscribe = undefined;
  write();
  if (props.live) unsubscribe = subscribeVisibleSecondTick((nowMs) => write(nowMs));
}

onMounted(sync);
watch(() => [props.live, props.format], sync, { flush: 'post' });
onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = undefined;
});
</script>
