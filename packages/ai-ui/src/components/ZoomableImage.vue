<script setup lang="ts">
/**
 * Vue port of T3 Code apps/web/src/components/chat/ZoomableImage.tsx,
 * f2cb0959d8b78014f3f003d84b206569dbb4af05. Copyright (c) 2026 T3 Tools Inc.
 * MIT; see THIRD_PARTY_NOTICES.md. Uses MemoFlow's already rendered image
 * and measured gallery stage; no draft annotation or new asset resolver.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';

defineProps<{ src: string; alt: string }>();
const { t } = useI18n();
const viewport = ref<HTMLDivElement>();
const frame = ref<HTMLDivElement>();
const zoom = ref(1);
const naturalSize = ref({ width: 0, height: 0 });
const available = ref({ width: 0, height: 0 });
const drag = shallowRef<{ pointerId: number; x: number; y: number; left: number; top: number }>();
let suppressClick = false;
let observer: ResizeObserver | undefined;

function measure() {
  const el = frame.value;
  if (
    !el ||
    (el.clientWidth === available.value.width && el.clientHeight === available.value.height)
  )
    return;
  available.value = { width: el.clientWidth, height: el.clientHeight };
  zoom.value = 1;
}
onMounted(() => {
  measure();
  if (frame.value && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure);
    observer.observe(frame.value);
  } else window.addEventListener('resize', measure);
  viewport.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  observer?.disconnect();
  window.removeEventListener('resize', measure);
});

function loaded(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  naturalSize.value = { width: image.naturalWidth, height: image.naturalHeight };
}
const pixels = computed(() => {
  const { width, height } = naturalSize.value;
  const room = available.value;
  if (!width || !height || !room.width || !room.height) return undefined;
  const scale = Math.min(1, room.width / width, room.height / height) * zoom.value;
  return { width: width * scale + 'px', height: height * scale + 'px' };
});

function pan(key: string) {
  const el = viewport.value;
  if (!el || zoom.value <= 1) return false;
  if ((key === 'ArrowLeft' || key === 'ArrowRight') && el.scrollWidth <= el.offsetWidth)
    return false;
  switch (key) {
    case 'ArrowLeft':
      el.scrollLeft -= 40;
      break;
    case 'ArrowRight':
      el.scrollLeft += 40;
      break;
    case 'ArrowUp':
      el.scrollTop -= 40;
      break;
    case 'ArrowDown':
      el.scrollTop += 40;
      break;
    default:
      return false;
  }
  return true;
}
defineExpose({ pan });

async function changeZoom(next: number, point?: MouseEvent) {
  const el = viewport.value;
  const clamped = Math.min(8, Math.max(1, next));
  if (!el || clamped === zoom.value) return;
  const bounds = el.getBoundingClientRect();
  const x = point ? point.clientX - bounds.left : el.clientWidth / 2;
  const y = point ? point.clientY - bounds.top : el.clientHeight / 2;
  const anchorX = (el.scrollLeft + x) / zoom.value;
  const anchorY = (el.scrollTop + y) / zoom.value;
  zoom.value = clamped;
  await nextTick();
  if (el !== viewport.value || zoom.value !== clamped) return;
  const resized = el.getBoundingClientRect();
  el.scrollLeft = anchorX * clamped - (bounds.left + x - resized.left);
  el.scrollTop = anchorY * clamped - (bounds.top + y - resized.top);
}
function wheel(event: WheelEvent) {
  if (!event.ctrlKey || !event.deltaY) return;
  event.preventDefault();
  const delta =
    event.deltaY *
    (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (viewport.value?.clientHeight ?? 1) : 1);
  void changeZoom(zoom.value * Math.exp(-delta * 0.01), event);
}
function onKeydown(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  switch (event.key) {
    case 'Enter':
    case ' ':
      if (!event.repeat) void changeZoom(zoom.value > 1 ? 1 : 2);
      break;
    case '+':
    case '=':
      void changeZoom(zoom.value * 1.5);
      break;
    case '-':
      void changeZoom(zoom.value / 1.5);
      break;
    case '0':
      void changeZoom(1);
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
}
function onClick(event: MouseEvent) {
  if (!suppressClick && event.detail <= 1) void changeZoom(zoom.value > 1 ? 1 : 2, event);
}
function startDrag(event: PointerEvent) {
  if (drag.value) return;
  suppressClick = false;
  const el = viewport.value;
  if (!el || event.pointerType !== 'mouse' || event.button !== 0 || zoom.value <= 1) return;
  const rect = el.getBoundingClientRect();
  if (event.clientX - rect.left >= el.clientWidth || event.clientY - rect.top >= el.clientHeight)
    return;
  el.setPointerCapture(event.pointerId);
  drag.value = {
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    left: el.scrollLeft,
    top: el.scrollTop,
  };
}
function moveDrag(event: PointerEvent) {
  const origin = drag.value;
  const el = viewport.value;
  if (!origin || origin.pointerId !== event.pointerId || !el) return;
  const dx = event.clientX - origin.x,
    dy = event.clientY - origin.y;
  if (Math.hypot(dx, dy) > 4) suppressClick = true;
  el.scrollLeft = origin.left - dx;
  el.scrollTop = origin.top - dy;
}
function endDrag(event: PointerEvent) {
  if (drag.value?.pointerId === event.pointerId) drag.value = undefined;
}
</script>
<template>
  <div ref="frame" class="ai-image-frame">
    <div
      ref="viewport"
      role="region"
      tabindex="0"
      :aria-label="alt || t('aiAssistant.chatPage.message.imagePreview')"
      :aria-description="t('aiAssistant.chatPage.message.imageZoomHelp')"
      class="ai-image-viewport"
      :style="{ ...pixels, cursor: zoom > 1 ? (drag ? 'grabbing' : 'grab') : 'zoom-in' }"
      @wheel="wheel"
      @click="onClick"
      @keydown="onKeydown"
      @pointerdown="startDrag"
      @pointermove="moveDrag"
      @pointerup="endDrag"
      @pointercancel="endDrag"
      @lostpointercapture="endDrag"
    >
      <img :src="src" :alt="alt" draggable="false" :style="pixels" @load="loaded" />
    </div>
    <span class="sr-only" aria-live="polite">{{ Math.round(zoom * 100) }}%</span>
  </div>
</template>
<style scoped>
.ai-image-frame {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-width: 0;
  height: 100%;
  max-width: min(92vw, 72rem);
  max-height: 82vh;
}
.ai-image-viewport {
  max-width: 100%;
  max-height: 100%;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 0.5rem;
}
.ai-image-viewport img {
  display: block;
  max-width: none;
  user-select: none;
}
</style>
