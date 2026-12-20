<script setup lang="ts">
import { computed, inject, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { AIChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';

const props = defineProps<{ surface: 'chat' | 'providers' | 'tools'; hidden?: boolean }>();
const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
const bridge = inject(DESKTOP_BRIDGE_KEY, null);
const slot = ref<HTMLElement>();
const failure = ref('');
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attempts = 0;
const delays = [100, 250, 500, 1000, 2000];
let frame = 0;
let last = '';
let revision = 0;
let active: { profileId: string; surface: string } | undefined;
const profile = computed(() =>
  access?.value?.unlockState === 'UNLOCKED' ? access.value.profile?.profileId : undefined,
);

// The settings dialog owns its native surface. A nested modal masks the entire
// window, but floating controls in the business pane only mask their own bounds.
function isCovered(el: HTMLElement, rect: DOMRect) {
  if (el.closest('[inert], [role="dialog"][data-state="closed"]')) return true;
  const layers = document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-side][data-state]',
  );
  for (const layer of layers) {
    if (layer.contains(el)) continue;
    const box = layer.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (layer.matches('dialog[open], [role="alertdialog"], [role="dialog"]:not([data-side])'))
      return true;
    if (
      box.left < rect.right &&
      box.right > rect.left &&
      box.top < rect.bottom &&
      box.bottom > rect.top
    )
      return true;
  }
  return false;
}

function publish() {
  const el = slot.value;
  const profileId = profile.value;
  if (!el || !bridge || !profileId || props.hidden || document.hidden) return hide();
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || isCovered(el, rect)) return hide();
  const bounds = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  const data = { profileId, surface: props.surface, bounds };
  const key = JSON.stringify(data);
  if (key === last) return;
  clearTimeout(retryTimer);
  last = key;
  active = { profileId, surface: props.surface };
  const current = ++revision;
  void bridge
    .invoke(AIChannels.T3_VIEW, data)
    .then((result) => {
      if (current !== revision) return;
      const reply = result as { ok?: boolean; error?: { code?: string; stage?: string } };
      if (reply?.ok) {
        attempts = 0;
        failure.value = '';
        return;
      }
      const error = reply?.error;
      const delay = delays[attempts];
      if (error?.code === 'T3_WINDOW_PENDING' && delay !== undefined) {
        attempts++;
        retryTimer = setTimeout(retry, delay);
        return;
      }
      failure.value =
        error?.stage === 'session'
          ? 'AI 服务启动失败'
          : error?.code === 'PROFILE_CHANGED'
            ? '当前账户不可用'
            : error?.code === 'T3_WINDOW_PENDING'
              ? '主窗口尚未就绪'
              : 'AI 页面加载失败';
    })
    .catch(() => {
      if (current === revision) failure.value = 'AI 页面通信失败';
    });
}
function schedule() {
  if (!frame)
    frame = requestAnimationFrame(() => {
      frame = 0;
      publish();
    });
}
function hide() {
  clearTimeout(retryTimer);
  attempts = 0;
  revision++;
  if (active) void bridge?.invoke(AIChannels.T3_VIEW, { ...active, bounds: null }).catch(() => {});
  active = undefined;
  last = '';
}
watch([profile, () => props.hidden, () => props.surface], () => {
  hide();
  failure.value = '';
  if (!props.hidden && profile.value) schedule();
});
let resize: ResizeObserver;
let overlays: MutationObserver;
onMounted(() => {
  resize = new ResizeObserver(schedule);
  resize.observe(slot.value!);
  overlays = new MutationObserver(schedule);
  overlays.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['inert', 'data-state', 'data-side', 'aria-hidden', 'hidden', 'open'],
  });
  window.addEventListener('resize', schedule);
  document.addEventListener('scroll', schedule, true);
  document.addEventListener('visibilitychange', publish);
  document.addEventListener('transitionend', schedule, true);
  document.addEventListener('animationend', schedule, true);
  schedule();
});
onBeforeUnmount(() => {
  hide();
  cancelAnimationFrame(frame);
  resize?.disconnect();
  overlays?.disconnect();
  window.removeEventListener('resize', schedule);
  document.removeEventListener('scroll', schedule, true);
  document.removeEventListener('visibilitychange', publish);
  document.removeEventListener('transitionend', schedule, true);
  document.removeEventListener('animationend', schedule, true);
});
function retry() {
  failure.value = '';
  last = '';
  schedule();
}
</script>
<template>
  <div
    ref="slot"
    class="flex h-full min-h-0 w-full flex-1 items-center justify-center"
    :data-t3-surface="surface"
  >
    <Button v-if="failure" type="button" @click="retry">{{ failure }}，点击重试</Button>
  </div>
</template>
