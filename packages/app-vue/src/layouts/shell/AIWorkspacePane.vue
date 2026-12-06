<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';

const open = defineModel<boolean>('open', { default: false });
const root = ref<HTMLElement | null>(null);
const navigation = ref<HTMLElement | null>(null);
const width = ref(0);
const collapsed = ref(false);
// This is the AI pane's budget, independent of the business panel and window width.
const wide = computed(() => width.value >= 680);
const docked = computed(() => wide.value && !collapsed.value);
const overlay = computed(() => !wide.value && open.value);
const { t } = useI18n();
let observer: ResizeObserver | undefined;
let returnFocus: HTMLElement | null = null;
function hideLeavingNavigation(el: Element) {
  el.setAttribute('inert', '');
  el.setAttribute('aria-hidden', 'true');
}
function restoreNavigation(el: Element) {
  el.removeAttribute('inert');
  el.removeAttribute('aria-hidden');
}
function close() {
  open.value = false;
}
function toggle() {
  if (wide.value) collapsed.value = !collapsed.value;
  else open.value = !open.value;
}
function reveal() {
  if (wide.value) collapsed.value = false;
  else open.value = true;
}
watch(wide, () => {
  open.value = false;
});
watch(overlay, async (visible) => {
  if (visible) {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    navigation.value?.querySelector<HTMLElement>('button, input, [tabindex="0"]')?.focus();
  } else if (returnFocus?.isConnected) {
    returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }
});
onMounted(() => {
  if (!root.value) return;
  width.value = root.value.getBoundingClientRect().width;
  observer = new ResizeObserver(([entry]) => {
    if (entry) width.value = entry.contentRect.width;
  });
  observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
defineExpose({ toggle, reveal, close });
</script>

<template>
  <div
    ref="root"
    class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    data-testid="ai-workspace-pane"
    @keydown.esc="close"
  >
    <Transition name="conversation-backdrop">
      <Button
        variant="ghost"
        size="icon"
        type="button"
        v-if="overlay"
        class="absolute inset-0 z-20 h-auto w-auto rounded-none bg-black/15 hover:bg-black/15"
        :aria-label="t('common.close')"
        data-testid="conversation-local-backdrop"
        @click="close"
      />
    </Transition>
    <Transition
      name="conversation-navigation"
      @before-leave="hideLeavingNavigation"
      @before-enter="restoreNavigation"
      @leave-cancelled="restoreNavigation"
    >
      <aside
        v-if="docked || overlay"
        ref="navigation"
        class="conversation-navigation z-30 flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-border bg-[hsl(var(--workspace-navigation))]"
        :class="docked ? 'relative' : 'absolute inset-y-0 left-0 shadow-xl'"
        :style="{
          '--conversation-navigation-width':
            (wide ? 240 : Math.max(0, Math.min(288, width - 48))) + 'px',
        }"
        :data-sidebar-presentation="docked ? 'docked' : 'overlay'"
        data-testid="shell-sidebar-pane"
        :aria-label="t('shell.conversation.navigation')"
      >
        <div class="conversation-navigation-content flex h-full min-h-0 flex-col">
          <slot name="navigation" :overlay="overlay" :close="close" />
        </div>
      </aside>
    </Transition>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="ai-workspace-chat">
      <slot :docked="docked" />
    </div>
  </div>
</template>

<style scoped>
.conversation-navigation,
.conversation-navigation-content {
  width: var(--conversation-navigation-width);
}

.conversation-navigation-enter-active,
.conversation-navigation-leave-active {
  transition:
    width 260ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 260ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease;
}

.conversation-navigation-enter-from[data-sidebar-presentation='docked'],
.conversation-navigation-leave-to[data-sidebar-presentation='docked'] {
  width: 0;
  opacity: 0;
  border-right-width: 0;
}

.conversation-navigation-enter-from[data-sidebar-presentation='overlay'],
.conversation-navigation-leave-to[data-sidebar-presentation='overlay'] {
  transform: translateX(-100%);
  opacity: 0;
}

.conversation-backdrop-enter-active,
.conversation-backdrop-leave-active {
  transition: opacity 220ms ease;
}
.conversation-backdrop-enter-from,
.conversation-backdrop-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .conversation-navigation-enter-active,
  .conversation-navigation-leave-active,
  .conversation-backdrop-enter-active,
  .conversation-backdrop-leave-active {
    transition: none;
  }
}
</style>
