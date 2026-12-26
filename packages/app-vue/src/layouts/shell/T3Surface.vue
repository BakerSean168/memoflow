<script setup lang="ts">
import { computed, inject, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { LoaderCircle } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { AIChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';

const props = defineProps<{
  surface: 'chat' | 'providers' | 'tools';
  hidden?: boolean;
  language?: 'en' | 'zh';
}>();
const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
const bridge = inject(DESKTOP_BRIDGE_KEY, null);
const slot = ref<HTMLElement>();
const failure = ref('');
const ready = ref(false);
const snapshot = ref('');
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attempts = 0;
const delays = [100, 250, 500, 1000, 2000];
let last = '';
let revision = 0;
let covering = false;
let active: { profileId: string; surface: string } | undefined;
const profile = computed(() =>
  access?.value?.unlockState === 'UNLOCKED' ? access.value.profile?.profileId : undefined,
);
const language = computed(() => {
  if (props.language) return props.language;
  const value = document.documentElement.lang.toLowerCase();
  return value.startsWith('zh') ? 'zh' : value.startsWith('en') ? 'en' : undefined;
});

// The settings dialog owns its native surface. A nested modal masks the entire
// window, but floating controls in the business pane only mask their own bounds.
function coverage(el: HTMLElement, rect: DOMRect) {
  if (el.closest('[inert], [role="dialog"][data-state="closed"]')) return 'modal';
  const layers = document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-side][data-state]',
  );
  let overlaps = false;
  for (const layer of layers) {
    if (layer.contains(el)) continue;
    const box = layer.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (
      layer.matches(
        'dialog[open], [role="alertdialog"], [role="dialog"]:not([data-side]):not([aria-modal="false"]):not([data-capsule-preview-content])',
      )
    )
      return 'modal';
    if (
      box.left < rect.right &&
      box.right > rect.left &&
      box.top < rect.bottom &&
      box.bottom > rect.top
    )
      overlaps = true;
  }
  return overlaps ? 'overlap' : null;
}

function publish() {
  const el = slot.value;
  const profileId = profile.value;
  if (!el || !bridge || !profileId || props.hidden || document.hidden) return hide();
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return hide();
  const covered = coverage(el, rect);
  if (covered === 'overlap' && props.surface === 'chat' && ready.value) return coverChat();
  if (covered) return hide();
  if (covering) {
    // The popover closed before the native view had to yield.
    covering = false;
    revision++;
    snapshot.value = '';
  }
  const bounds = {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  };
  const data = {
    profileId,
    surface: props.surface,
    bounds,
    ...(language.value ? { language: language.value } : {}),
  };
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
      const reply = result as {
        ok?: boolean;
        error?: { code?: string; stage?: string };
      };
      snapshot.value = '';
      if (reply?.ok) {
        ready.value = true;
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
let frame = 0;
let settle: ReturnType<typeof setTimeout> | undefined;
let wake: MessageChannel | undefined;
let wakeQueued = false;
function flush() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  clearTimeout(settle);
  settle = undefined;
  wakeQueued = false;
  publish();
}
function schedule() {
  if (frame || settle !== undefined || wakeQueued) return;
  // Chromium suspends animation frames for a hidden or occluded page, and on
  // macOS the native surface that covers the shell is itself enough to stop
  // them. Publishing only from `requestAnimationFrame` therefore never reports
  // bounds there. Keep the frame for coalescing, but never depend on one
  // arriving.
  frame = requestAnimationFrame(flush);
  settle = setTimeout(flush, 100);
  // macOS also suspends the timer budget of a background/occluded renderer
  // after a few minutes, which silently stopped layout publication: the shell
  // stopped answering the packaged smoke's DOM probe while the main process
  // and the native view stayed alive (Nightly run 52014267523). Layout
  // publication is state, not a frame, so a message task is the fallback that
  // stays alive when timers are suspended.
  wake ??= new MessageChannel();
  wakeQueued = true;
  wake.port1.onmessage = () => {
    if (wakeQueued) flush();
  };
  wake.port2.postMessage(null);
}
function coverChat() {
  if (!active || covering) return;
  // A rapid reopen can interrupt restoration while the previous frame is still painted.
  if (snapshot.value) return hide(true);
  covering = true;
  const current = ++revision;
  void bridge
    ?.invoke(AIChannels.T3_VIEW, { ...active, bounds: null, captureOnly: true })
    .then((result) => {
      if (current !== revision) return;
      const reply = result as { ok?: boolean; data?: string };
      if (reply?.ok && reply.data) snapshot.value = reply.data;
      else hide(true);
    })
    .catch(() => {
      if (current === revision) hide(true);
    });
}
function onFrameLoaded() {
  // Leave one paint between loading the image and removing the native view above it.
  const current = revision;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (current !== revision || !covering) return;
      const el = slot.value;
      if (el && coverage(el, el.getBoundingClientRect()) === 'overlap') hide(true);
      else publish();
    }),
  );
}
function hide(keepFrame = false) {
  covering = false;
  if (!keepFrame) {
    ready.value = false;
    snapshot.value = '';
  }
  clearTimeout(retryTimer);
  attempts = 0;
  revision++;
  if (active) void bridge?.invoke(AIChannels.T3_VIEW, { ...active, bounds: null }).catch(() => {});
  active = undefined;
  last = '';
}
// A collapsed chat column stays mounted. Warm it once per unlocked profile.
watch(
  profile,
  (profileId, _, onCleanup) => {
    if (!profileId || !bridge || props.surface !== 'chat' || !props.hidden) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => {
      stopped = true;
      clearTimeout(timer);
    });
    async function warm(attempt: number) {
      if (stopped || !props.hidden) return;
      const result = (await bridge
        ?.invoke(AIChannels.T3_VIEW, {
          profileId,
          surface: 'chat',
          bounds: null,
          ...(language.value ? { language: language.value } : {}),
          preload: true,
        })
        .catch(() => undefined)) as { error?: { code?: string } } | undefined;
      const delay = delays[attempt];
      if (!stopped && result?.error?.code === 'T3_WINDOW_PENDING' && delay !== undefined)
        timer = setTimeout(() => void warm(attempt + 1), delay);
    }
    void warm(0);
  },
  { immediate: true },
);
watch([profile, language, () => props.hidden, () => props.surface], () => {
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
    attributeFilter: [
      'inert',
      'aria-modal',
      'data-state',
      'data-side',
      'aria-hidden',
      'hidden',
      'open',
    ],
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
  frame = 0;
  clearTimeout(settle);
  settle = undefined;
  wakeQueued = false;
  wake?.port1.close();
  wake?.port2.close();
  wake = undefined;
  resize?.disconnect();
  overlays?.disconnect();
  window.removeEventListener('resize', schedule);
  document.removeEventListener('scroll', schedule, true);
  document.removeEventListener('visibilitychange', publish);
  document.removeEventListener('transitionend', schedule, true);
  document.removeEventListener('animationend', schedule, true);
});
function retry() {
  ready.value = false;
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
    <img
      v-else-if="snapshot"
      :src="snapshot"
      @load="onFrameLoaded"
      @error="covering && hide(true)"
      alt=""
      draggable="false"
      class="pointer-events-none h-full min-h-0 w-full min-w-0 object-fill"
    />
    <span
      v-else-if="!ready && !hidden && profile"
      role="status"
      aria-label="正在加载 AI 页面"
      class="text-muted-foreground"
    >
      <LoaderCircle aria-hidden="true" class="h-5 w-5 animate-spin motion-reduce:animate-none" />
    </span>
  </div>
</template>
