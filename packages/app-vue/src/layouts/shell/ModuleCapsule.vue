<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type { Component } from 'vue';
import { keyboard } from '../../shared/keyboard/runtime';
import { displayChord } from '../../shared/keyboard/keymap';
import { useI18n } from 'vue-i18n';
import { Popover, PopoverAnchor, PopoverContent } from '@memoflow/ui-vue-shadcn';
import CapsuleCountBadge from './CapsuleCountBadge.vue';

const props = withDefaults(
  defineProps<{
    id: string;
    label: string;
    route: string;
    icon: Component;
    /** 未读/待办计数；null 不显示，0 常显（Phase 5 / UI-008）。 */
    badge?: number | null;
    previewSize?: 'compact' | 'default' | 'wide';
    /** 当前路由即该入口（宿主提供的插件页）。 */
    active?: boolean;
    /** false 时只渲染主入口，不提供摘要预览按钮。 */
    preview?: boolean;
  }>(),
  // An absent Boolean prop is cast to false by Vue; built-in modules keep the preview.
  { preview: true },
);

const emit = defineEmits<{
  (e: 'open', payload: { id: string; route: string }): void;
}>();

defineSlots<{
  default?: (props: { closePreview: () => void }) => unknown;
}>();

const { t } = useI18n();
const previewHint = computed(
  () =>
    keyboard.commands.value
      .find((command) => command.id === `module.${props.id}.preview`)
      ?.keys.map((key) => displayChord(key, keyboard.engine.host))
      .join(' / ') ?? '',
);

type CapsuleOpenMode = 'closed' | 'hover' | 'pinned';

const previewButton = ref<HTMLButtonElement | null>(null);
const openMode = ref<CapsuleOpenMode>('closed');
watch(keyboard.preview, (id) => {
  if (id === props.id) {
    if (openMode.value === 'closed') {
      clearOpenTimer();
      clearCloseTimer();
      openMode.value = 'pinned';
    }
  } else if (openMode.value !== 'closed') dismissPreview();
});
watch(openMode, (mode) => {
  if (mode !== 'closed') keyboard.preview.value = props.id;
  else if (keyboard.preview.value === props.id) keyboard.closePreview();
});
const open = computed(() => openMode.value !== 'closed');
/** Notification retains its red attention color; all counts sit outside the content layout. */
const inlineBadge = computed(
  () => props.id === 'notification' && typeof props.badge === 'number' && props.badge >= 0,
);
const trailingBadge = computed(
  () => props.id !== 'notification' && typeof props.badge === 'number' && props.badge >= 0,
);
const previewWidthClass = computed(() => {
  if (props.previewSize === 'compact') return 'w-72';
  if (['goal', 'routine'].includes(props.id)) return 'w-[448px]';
  if (['task', 'note', 'schedule', 'notification'].includes(props.id)) return 'w-[480px]';
  if (props.previewSize === 'wide') return 'w-[24rem]';
  return 'w-[22rem]';
});
// Match the app-wide tooltip dwell so capsule previews feel consistent with other hover affordances.
const HOVER_OPEN_DELAY_MS = 300;
let openTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;

function clearOpenTimer(): void {
  if (openTimer) {
    clearTimeout(openTimer);
    openTimer = null;
  }
}

function clearCloseTimer(): void {
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
}

function keepHoverPreviewOpen(): void {
  clearOpenTimer();
  clearCloseTimer();
  if (openMode.value === 'closed') openMode.value = 'hover';
}

function scheduleHoverOpen(): void {
  if (openMode.value !== 'closed' || openTimer) return;
  clearCloseTimer();
  openTimer = setTimeout(() => {
    openTimer = null;
    if (openMode.value === 'closed') openMode.value = 'hover';
  }, HOVER_OPEN_DELAY_MS);
}

function previewHasFocus(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const content = [
    ...document.querySelectorAll<HTMLElement>('[data-capsule-preview-content]'),
  ].find((entry) => entry.dataset.capsulePreviewContent === props.id);
  return Boolean(content?.contains(active));
}

function scheduleClose(): void {
  clearOpenTimer();
  if (openMode.value !== 'hover') return;
  clearCloseTimer();
  // Always defer the focus check. A focusout event can fire while document.activeElement
  // still points at the old control; checking only at event time can leave hover-open
  // workspaces stranded after the user tabs/clicks away.
  closeTimer = setTimeout(() => {
    if (openMode.value === 'hover' && !previewHasFocus()) {
      openMode.value = 'closed';
    }
    closeTimer = null;
  }, 180);
}

function focusPreviewContent(): void {
  const content = [
    ...document.querySelectorAll<HTMLElement>('[data-capsule-preview-content]'),
  ].find((entry) => entry.dataset.capsulePreviewContent === props.id);
  const target = content?.querySelector<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([data-keyboard-list])',
  );
  (target ?? content)?.focus({ preventScroll: true });
}

function togglePinned(event: MouseEvent): void {
  clearOpenTimer();
  clearCloseTimer();
  openMode.value = openMode.value === 'pinned' ? 'closed' : 'pinned';
  if (openMode.value === 'pinned' && event.detail === 0) {
    void nextTick(focusPreviewContent);
  }
}

function handleOpenChange(value: boolean): void {
  // The capsule owns opening (hover vs pinned). Reka still owns outside/Escape
  // dismissal and may request a close through the controlled Popover root.
  if (!value) dismissPreview();
}

function handleEscape(): void {
  const restoreFocus = previewHasFocus();
  dismissPreview();
  if (restoreFocus) void nextTick(() => previewButton.value?.focus({ preventScroll: true }));
}

function dismissPreview(): void {
  clearOpenTimer();
  clearCloseTimer();
  openMode.value = 'closed';
  if (keyboard.preview.value === props.id) keyboard.closePreview();
}

function enterModule(): void {
  dismissPreview();
  emit('open', { id: props.id, route: props.route });
}

onBeforeUnmount(() => {
  if (keyboard.preview.value === props.id) keyboard.closePreview();
  clearOpenTimer();
  clearCloseTimer();
});
</script>

<template>
  <Popover :open="open" @update:open="handleOpenChange">
    <div
      class="module-capsule relative flex shrink-0 items-center overflow-visible rounded-md bg-transparent text-[hsl(var(--foreground-muted))] transition-[background-color,border-color,color] duration-150 hover:bg-[hsl(var(--hover))]"
      :data-testid="`capsule-${id}`"
    >
      <button
        type="button"
        class="module-capsule-main flex h-8 rounded-md min-w-8 items-center gap-1.5 px-2 text-[12px] font-normal leading-none text-[hsl(var(--foreground-muted))] transition-colors hover:bg-[hsl(var(--selected)/0.72)] hover:text-foreground focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        :class="
          active
            ? 'bg-[hsl(var(--selected)/0.72)] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.46)]'
            : ''
        "
        :data-testid="`capsule-nav-${id}`"
        :title="label"
        :aria-label="label"
        :aria-current="active ? 'page' : undefined"
        @click="enterModule"
      >
        <component :is="icon" class="h-3.5 w-3.5 shrink-0 opacity-90" aria-hidden="true" />
        <span class="module-capsule-label">{{ label }}</span>
      </button>

      <PopoverAnchor v-if="preview !== false" as-child>
        <button
          ref="previewButton"
          type="button"
          class="relative flex h-8 min-w-4 shrink-0 items-center justify-center px-0.5 text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--selected)/0.72)] hover:text-foreground focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          :data-testid="`capsule-preview-${id}`"
          :aria-label="trailingBadge ? undefined : t('shell.previewModule', { name: label })"
          :title="
            previewHint ? `${t('shell.previewModule', { name: label })} (${previewHint})` : label
          "
          :aria-expanded="open"
          aria-haspopup="dialog"
          @mouseenter="scheduleHoverOpen"
          @mouseleave="scheduleClose"
          @click="togglePinned"
        >
          <span
            v-if="inlineBadge"
            class="absolute top-0 right-0 translate-x-1/2 -translate-y-1/2 z-20 flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none text-white"
            :class="badge === 0 ? 'bg-muted' : 'bg-destructive'"
            :data-testid="`capsule-badge-${id}`"
            :aria-label="t('shell.moduleWithCount', { name: label, count: badge })"
          >
            {{ badge! > 99 ? '99+' : badge }}
          </span>
          <CapsuleCountBadge
            v-if="trailingBadge"
            class="absolute top-0 right-0 translate-x-1/2 -translate-y-1/2 z-20"
            :id="id"
            :label="label"
            :count="badge!"
          />
        </button>
      </PopoverAnchor>
    </div>

    <PopoverContent
      v-if="preview !== false"
      class="z-50 max-w-[calc(100vw-1rem)] rounded-xl border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-overlay))] p-3 shadow-[0_18px_48px_rgba(0,0,0,0.28),0_2px_8px_rgba(0,0,0,0.18)]"
      :class="[
        previewWidthClass,
        ['goal', 'task', 'routine', 'note', 'schedule', 'notification'].includes(id) && 'p-4',
      ]"
      :style="
        ['goal', 'task', 'routine', 'note', 'schedule', 'notification'].includes(id)
          ? {
              maxHeight: 'calc(var(--reka-popover-content-available-height, 100vh) - 8px)',
              overflow: 'hidden',
            }
          : undefined
      "
      :collision-padding="8"
      align="start"
      :side-offset="8"
      :data-capsule-preview-content="id"
      tabindex="-1"
      @mouseenter="keepHoverPreviewOpen"
      @mouseleave="scheduleClose"
      @focusin="keepHoverPreviewOpen"
      @focusout="scheduleClose"
      @open-auto-focus.prevent
      @close-auto-focus.prevent
      @escape-key-down="handleEscape"
      @pointer-down-outside="dismissPreview"
    >
      <slot :close-preview="dismissPreview" />
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@container window-header (max-width: 1120px) {
  .module-capsule-main {
    padding-inline: 0.45rem;
  }
}

@container window-header (max-width: 900px) {
  .module-capsule-main {
    width: 2rem;
    justify-content: center;
    padding-inline: 0;
  }

  .module-capsule-label {
    display: none;
  }
}
</style>
