<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';

const HEIGHT_TRANSITION_FALLBACK_MS = 250;

const contentRef = ref<HTMLElement | null>(null);
const currentHeight = ref<number | null>(null);
const isClipping = ref(false);

let observer: ResizeObserver | null = null;
let fallbackTimer: number | null = null;
let firstRaf: number | null = null;
let secondRaf: number | null = null;

function clearTimers() {
  if (fallbackTimer !== null) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (firstRaf !== null) {
    window.cancelAnimationFrame(firstRaf);
    firstRaf = null;
  }
  if (secondRaf !== null) {
    window.cancelAnimationFrame(secondRaf);
    secondRaf = null;
  }
}

function scheduleFallback() {
  if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
  fallbackTimer = window.setTimeout(() => {
    isClipping.value = false;
    fallbackTimer = null;
  }, HEIGHT_TRANSITION_FALLBACK_MS);
}

function measure() {
  const el = contentRef.value;
  if (!el) return;
  const next = Math.ceil(el.scrollHeight || el.getBoundingClientRect().height);
  if (currentHeight.value === next) return;
  if (currentHeight.value !== null) {
    isClipping.value = true;
    scheduleFallback();
  }
  currentHeight.value = next;
}

function measureAfterPaint() {
  if (firstRaf !== null) window.cancelAnimationFrame(firstRaf);
  if (secondRaf !== null) window.cancelAnimationFrame(secondRaf);
  measure();
  firstRaf = window.requestAnimationFrame(() => {
    firstRaf = null;
    measure();
    secondRaf = window.requestAnimationFrame(() => {
      secondRaf = null;
      measure();
    });
  });
}

function onTransitionEnd(event: TransitionEvent) {
  if (event.target !== event.currentTarget || event.propertyName !== 'height') return;
  isClipping.value = false;
  if (fallbackTimer !== null) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
}

onMounted(() => {
  measureAfterPaint();
  if (typeof ResizeObserver !== 'undefined' && contentRef.value) {
    observer = new ResizeObserver(() => measureAfterPaint());
    observer.observe(contentRef.value);
  }
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  clearTimers();
});
</script>

<template>
  <div
    data-slot="animated-height"
    class="transition-[height] duration-200 ease-out motion-reduce:transition-none [overflow-clip-margin:2px]"
    :style="
      currentHeight === null
        ? undefined
        : {
            height: `${currentHeight}px`,
            overflow: isClipping ? 'clip' : 'visible',
          }
    "
    @transitionend="onTransitionEnd"
  >
    <div ref="contentRef">
      <slot />
    </div>
  </div>
</template>
