<script setup lang="ts">
import { computed, inject, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { LoaderCircle } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { AIChannels } from '@memoflow/desktop-contracts';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';

const props = defineProps<{
  surface: 'chat' | 'providers' | 'tools';
  hidden?: boolean;
  language?: 'en' | 'zh';
}>();
const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
const bridge = inject(DESKTOP_BRIDGE_KEY, null);
const { t } = useI18n();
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
let hideEpoch = 0;
let active: { profileId: string; surface: string } | undefined;
let transientActive: { profileId: string; surface: string } | undefined;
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
  if (!el || !bridge || !profileId || props.hidden) return hide();
  // `document.hidden` is advisory here: the shell can still lay the slot out
  // behind a native surface on macOS (Nightly run 52027019113), and the
  // geometry checks below are what decide whether the slot is showable.
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return hide();
  const covered = coverage(el, rect);
  if (covered === 'overlap' && props.surface === 'chat' && ready.value) return coverChat();
  if (covered === 'overlap') return hide(false, true);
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
  // The slot is laid out and is showing (or being asked to show) the surface.
  settling = false;
  const key = JSON.stringify(data);
  if (key === last) return;
  clearTimeout(retryTimer);
  last = key;
  active = { profileId, surface: props.surface };
  transientActive = undefined;
  const current = ++revision;
  const epoch = hideEpoch;
  void bridge
    .invoke(AIChannels.T3_VIEW, data)
    .then((result) => {
      // A reply from a superseded request must not touch the lifecycle of the
      // newer one: the explicit hide/switch that superseded it already sent its
      // own request, so only the latest request may drive visibility/readiness.
      if (current !== revision) return;
      // An explicit hide landed while the main process was still loading the
      // view: undo the now-stale show instead of leaving it over the next
      // screen (Nightly run 52027019113: macOS hung on a providers view shown
      // over shortcuts).
      if (props.hidden || epoch !== hideEpoch) return hide();
      const reply = result as {
        ok?: boolean;
        error?: { code?: string; stage?: string };
        notice?: { code?: string };
      };
      snapshot.value = '';
      if (reply?.ok) {
        ready.value = true;
        attempts = 0;
        failure.value = '';
        // One-time upgrade notice from the main process (#1984): the T3 page
        // moved to a stable origin, so remote environments need one fresh
        // pairing. The backend/catalog and local chats are unaffected.
        if (reply.notice?.code === 'T3_ORIGIN_REPAIRED')
          toast.info(t('shell.aiView.stableOriginNotice'));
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
let wake: MessageChannel | undefined;
// Set while the native surface should be shown but the slot is not currently
// presenting a live layout (zero size, covered, or a hide that raced a show).
// The message task keeps checking until the slot is back, because frames and
// timers are not reliable while a native view covers the shell.
let settling = false;
function flush() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  publish();
}
function schedule() {
  if (props.hidden || !profile.value) return;
  // Chromium suspends animation frames for a hidden or occluded page, and on
  // macOS the native surface that covers the shell is itself enough to stop
  // them. Publishing only from `requestAnimationFrame` therefore never reports
  // bounds there. Keep the frame for coalescing, but never depend on one
  // arriving.
  if (!frame) frame = requestAnimationFrame(flush);
  settling = true;
  // Never park a timer on the page's throttled timer budget: on macOS a
  // background/occluded renderer with a live timer has its timer wakeup moved
  // onto a long exponential back-off (Nightly run 52027019113: the shell kept
  // answering DOM probes while no queued timer ever fired, so neither layout
  // nor a queued hide ever ran). A message task is not part of the timer
  // budget and does not need a frame; re-arm it on message tasks while the
  // surface is still settling so no single lost task can strand it.
  wake ??= new MessageChannel();
  wake.port1.onmessage = () => {
    // The task may arrive after a hide dropped the pending frame: publish()
    // is idempotent and checks every precondition itself.
    flush();
    if (settling && !props.hidden && profile.value) schedule();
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
function hide(keepFrame = false, transient = keepFrame) {
  covering = false;
  if (!keepFrame) {
    ready.value = false;
    snapshot.value = '';
  }
  clearTimeout(retryTimer);
  attempts = 0;
  revision++;
  hideEpoch++;
  // Dropping the queued frame/task here also drops a layout that was already
  // sampled; mark the surface as settling so the next message task re-samples
  // once the slot is showable again.
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  settling = true;
  if (active) {
    void bridge
      ?.invoke(AIChannels.T3_VIEW, {
        ...active,
        bounds: null,
        ...(transient ? { transient: true } : {}),
      })
      .catch(() => {});
    transientActive = transient ? active : undefined;
  } else if (transientActive && !transient) {
    // The surface was covered transiently (menu/popover) and is now really
    // leaving (collapse/unmount): clear the transient state in the main process.
    void bridge?.invoke(AIChannels.T3_VIEW, { ...transientActive, bounds: null }).catch(() => {});
    transientActive = undefined;
  } else if (!transient) {
    transientActive = undefined;
  }
  active = undefined;
  last = '';
}
watch([profile, language, () => props.hidden, () => props.surface], () => {
  hide();
  failure.value = '';
  if (!props.hidden && profile.value) schedule();
});
let resize: ResizeObserver;
let overlays: MutationObserver;
let stopWake: (() => void) | undefined;
onMounted(() => {
  // The main process nudges the shell while a native T3 view covers it: the
  // occluded renderer's timers are throttled on macOS but message tasks still
  // run (Nightly run 52027019113). Re-sample on message tasks only.
  const wake = (window as { memoFlowT3?: { onLayoutWake?: (callback: () => void) => () => void } })
    .memoFlowT3?.onLayoutWake;
  if (typeof wake === 'function')
    stopWake = wake(() => {
      if (!props.hidden && profile.value) schedule();
    });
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
  settling = false;
  cancelAnimationFrame(frame);
  frame = 0;
  wake?.port1.close();
  wake?.port2.close();
  wake = undefined;
  stopWake?.();
  stopWake = undefined;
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
