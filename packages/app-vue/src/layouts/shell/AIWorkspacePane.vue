<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { X } from '@lucide/vue';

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
    <button
      type="button"
      v-if="overlay"
      class="absolute inset-0 z-20 bg-black/15"
      :aria-label="t('common.close')"
      data-testid="conversation-local-backdrop"
      @click="close"
    />
    <aside
      v-if="docked || overlay"
      ref="navigation"
      class="z-30 flex min-h-0 shrink-0 flex-col border-r border-border bg-[hsl(var(--workspace-navigation))]"
      :class="docked ? 'relative w-60' : 'absolute inset-y-0 left-0 shadow-xl'"
      :style="docked ? undefined : { width: 'min(18rem, calc(100% - 3rem))' }"
      :data-sidebar-presentation="docked ? 'docked' : 'overlay'"
      data-testid="shell-sidebar-pane"
      :aria-label="t('shell.conversation.navigation')"
    >
      <div
        v-if="overlay"
        class="flex h-9 shrink-0 items-center justify-between border-b border-border px-2 text-xs text-muted-foreground"
      >
        <span>{{ t('shell.conversation.navigation') }}</span>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
          :aria-label="t('common.close')"
          @click="close"
        >
          <X class="h-4 w-4" />
        </button>
      </div>
      <slot name="navigation" />
    </aside>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="ai-workspace-chat">
      <slot :docked="docked" />
    </div>
  </div>
</template>
