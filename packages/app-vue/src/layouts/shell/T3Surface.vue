<script setup lang="ts">
import { inject, onMounted, onBeforeUnmount, ref, watchEffect } from 'vue';
import { AIChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';

const props = defineProps<{ surface: 'chat' | 'providers' | 'tools'; hidden?: boolean }>();
const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
const bridge = inject(DESKTOP_BRIDGE_KEY, null);
const slot = ref<HTMLElement>();
const failed = ref(false);
let frame = 0;
let last = '';
let revision = 0;
let active: { profileId: string; surface: string } | undefined;
function publish() {
  const el = slot.value;
  const profileId = access?.value?.unlockState === 'UNLOCKED' && access.value.profile?.profileId;
  if (!el || !bridge || !profileId) return;
  const rect = el.getBoundingClientRect();
  const dialog = el.closest('[role="dialog"]');
  const covered = Array.from(
    document.querySelectorAll(
      '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]',
    ),
  ).some((node) => node !== dialog && !node.contains(el) && node.getClientRects().length);
  const visible =
    !props.hidden &&
    !document.hidden &&
    !covered &&
    !el.closest('[inert]') &&
    rect.width > 0 &&
    rect.height > 0;
  const bounds = visible
    ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    : null;
  const data = { profileId, surface: props.surface, bounds };
  const key = JSON.stringify(data);
  if (key === last) return;
  last = key;
  active = { profileId, surface: props.surface };
  const current = ++revision;
  void bridge
    .invoke(AIChannels.T3_VIEW, data)
    .then((result) => {
      if (current === revision) failed.value = !(result as { ok?: boolean })?.ok;
    })
    .catch(() => {
      if (current === revision) failed.value = true;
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
  revision++;
  if (active) void bridge?.invoke(AIChannels.T3_VIEW, { ...active, bounds: null }).catch(() => {});
  active = undefined;
  last = '';
}
watchEffect(() => {
  if (
    props.hidden ||
    access?.value?.unlockState !== 'UNLOCKED' ||
    (active && active.profileId !== access.value.profile?.profileId)
  )
    hide();
  if (!props.hidden && access?.value?.profile?.profileId) schedule();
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
    attributeFilter: ['inert', 'data-state', 'aria-hidden'],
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
    <button v-if="failed" type="button" @click="retry">AI 页面加载失败，点击重试</button>
  </div>
</template>
