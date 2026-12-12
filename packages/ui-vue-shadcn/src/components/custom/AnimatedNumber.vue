<script setup lang="ts">
import { computed } from 'vue';
import NumberFlow, { type Format } from '@number-flow/vue';

const props = withDefaults(
  defineProps<{
    value: number;
    format?: Format;
    prefix?: string;
    suffix?: string;
    willChange?: boolean;
  }>(),
  {
    format: undefined,
    prefix: undefined,
    suffix: undefined,
    willChange: false,
  },
);

const isTestEnv = Boolean(
  (
    globalThis as {
      __vitest_worker__?: unknown;
      process?: { env?: { VITEST?: unknown } };
    }
  ).__vitest_worker__ ||
    (
      globalThis as {
        process?: { env?: { VITEST?: unknown } };
      }
    ).process?.env?.VITEST,
);

const canUseNumberFlow =
  !isTestEnv &&
  typeof window !== 'undefined' &&
  typeof customElements !== 'undefined' &&
  typeof HTMLElement !== 'undefined' &&
  'attachInternals' in HTMLElement.prototype;

const numberTiming = {
  duration: 480,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
} as const;

const opacityTiming = {
  duration: 240,
  easing: 'ease-out',
} as const;

const fallbackText = computed(() => {
  const formatted = props.format
    ? new Intl.NumberFormat(undefined, props.format).format(props.value)
    : String(props.value);
  return `${props.prefix ?? ''}${formatted}${props.suffix ?? ''}`;
});
</script>

<template>
  <NumberFlow
    v-if="canUseNumberFlow"
    class="tabular-nums"
    :value="value"
    :format="format"
    :prefix="prefix"
    :suffix="suffix"
    :will-change="willChange"
    :transform-timing="numberTiming"
    :spin-timing="numberTiming"
    :opacity-timing="opacityTiming"
  />
  <span v-else class="tabular-nums">{{ fallbackText }}</span>
</template>
