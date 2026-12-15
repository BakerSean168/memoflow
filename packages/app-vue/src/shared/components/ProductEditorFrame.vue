<script setup lang="ts">
import { nextTick, onBeforeUnmount, watch } from 'vue';
import { Dialog } from '@memoflow/ui-vue-shadcn';
import PaneScopedDialog from './PaneScopedDialog.vue';
import ProductDialogShell from './ProductDialogShell.vue';

/**
 * Reuse Goal's established business-pane editor behavior without changing the
 * form's fields, validation or owner-specific close guard.
 * Global presentation remains available for independent/legacy callers.
 */
const props = withDefaults(
  defineProps<{
    open: boolean;
    presentation?: 'dialog' | 'panel';
    testId: string;
    titleId: string;
    initialFocusSelector?: string;
    returnFocusSelector?: string;
    closeDisabled?: boolean;
    /**
     * Owners with nested pane pickers set this while a picker is open so only
     * the owning form goes inert; the sibling picker surface stays interactive.
     */
    inert?: boolean;
    recipe?: 'form' | 'inspect' | 'config' | 'workspace';
    bodyClass?: string;
    contentClass?: string;
    paneSize?: 'compact' | 'standard' | 'wide' | 'picker';
    paneHeightMode?: 'content' | 'workspace';
  }>(),
  {
    presentation: 'dialog',
    initialFocusSelector: undefined,
    returnFocusSelector: undefined,
    closeDisabled: false,
    inert: false,
    recipe: 'workspace',
    bodyClass: undefined,
    contentClass: undefined,
    paneSize: 'wide',
    paneHeightMode: 'workspace',
  },
);
const emit = defineEmits<{ 'update:open': [boolean] }>();

let returnFocus: HTMLElement | null = null;
let cancelReturnFocusGuard: (() => void) | null = null;
function canRestoreFocus(target: HTMLElement | null): target is HTMLElement {
  if (
    !target?.isConnected ||
    target === document.body ||
    target.closest('[inert], [aria-hidden="true"], [role="menu"][data-state="closed"]')
  )
    return false;
  for (let element: HTMLElement | null = target; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}
/**
 * Return focus is a one-shot nextTick restore in the naive form, but closing a
 * pane editor races the surface settling around it: the owner subtree may
 * still be inert / aria-hidden / display:none on that tick, or the restored
 * control may be hidden or replaced a frame later, dropping focus to body.
 * On loaded machines that interleaving is exactly what keyboard users (and
 * the #459 visual acceptance) hit. Guard the restore for a bounded window:
 * retry on DOM mutations until the target is restorable, reclaim focus only
 * when it falls back to body, and stand down the moment the user interacts
 * or another surface legitimately takes focus. Same contract as the panel
 * resize focus guard in useShellPanelResize.
 */
function guardReturnFocus(captured: HTMLElement | null, selector: string | undefined): void {
  cancelReturnFocusGuard?.();
  let settled = false;
  let frame = 0;
  const settle = () => {
    if (settled) return;
    settled = true;
    cancelReturnFocusGuard = null;
    observer.disconnect();
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('pointerdown', settle, true);
    document.removeEventListener('keydown', settle, true);
    window.clearTimeout(deadline);
    if (frame) cancelAnimationFrame(frame);
  };
  const resolveTarget = (): HTMLElement | null =>
    canRestoreFocus(captured)
      ? captured
      : selector
        ? document.querySelector<HTMLElement>(selector)
        : null;
  const attempt = () => {
    frame = 0;
    if (settled) return;
    if (props.open) {
      settle();
      return;
    }
    const target = resolveTarget();
    if (!canRestoreFocus(target)) return;
    const active = document.activeElement;
    if (active === target) return;
    const editorPane = document.querySelector(
      '[data-testid="' + props.testId + '"][data-editor-presentation="pane"]',
    );
    const focusIsUnclaimed =
      !active ||
      active === document.body ||
      (editorPane !== null && editorPane.contains(active)) ||
      // A closing confirmation dialog still holds focus on this tick; it is
      // about to unmount and drop focus to body, so it does not own it.
      (active instanceof HTMLElement &&
        active.closest('[role="dialog"], [role="alertdialog"]') !== null) ||
      active === captured;
    if (!focusIsUnclaimed) {
      // Another surface owns focus now; never steal it back.
      settle();
      return;
    }
    target.focus({ preventScroll: true });
  };
  const scheduleAttempt = () => {
    if (!frame) frame = requestAnimationFrame(attempt);
  };
  const onFocusIn = (event: FocusEvent) => {
    if (event.target === document.body) scheduleAttempt();
    else if (event.target !== resolveTarget()) settle();
  };
  const observer = new MutationObserver(scheduleAttempt);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['inert', 'style', 'class', 'aria-hidden'],
  });
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', settle, true);
  document.addEventListener('keydown', settle, true);
  const deadline = window.setTimeout(settle, 2000);
  cancelReturnFocusGuard = settle;
  void nextTick(attempt);
}

watch(
  () => props.open,
  async (open, wasOpen) => {
    if (props.presentation !== 'panel') return;
    if (open && !wasOpen) {
      cancelReturnFocusGuard?.();
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      await nextTick();
      if (!props.open || !props.initialFocusSelector) return;
      const pane = document.querySelector<HTMLElement>(
        '[data-testid="' + props.testId + '"][data-editor-presentation="pane"]',
      );
      pane?.querySelector<HTMLElement>(props.initialFocusSelector)?.focus({ preventScroll: true });
    } else if (!open && wasOpen) {
      const captured = returnFocus;
      returnFocus = null;
      guardReturnFocus(captured, props.returnFocusSelector);
    }
  },
  { flush: 'post', immediate: true },
);
onBeforeUnmount(() => cancelReturnFocusGuard?.());
</script>

<template>
  <PaneScopedDialog
    v-if="presentation === 'panel'"
    :open="open"
    :test-id="testId"
    :title-id="titleId"
    :close-disabled="closeDisabled"
    :close-test-id="`${testId}-close`"
    :inert="inert"
    :size="paneSize"
    :height-mode="paneHeightMode"
    @close="emit('update:open', false)"
  >
    <template #title><slot name="title" /></template>
    <template v-if="$slots.description" #description><slot name="description" /></template>
    <template v-if="$slots.actions" #actions><slot name="actions" /></template>
    <template v-if="$slots.status" #status><slot name="status" /></template>
    <slot />
    <template #footer><slot name="footer" /></template>
  </PaneScopedDialog>
  <Dialog v-else :open="open" @update:open="emit('update:open', $event)">
    <ProductDialogShell
      :open="open"
      :test-id="testId"
      :close-disabled="closeDisabled"
      @request-close="emit('update:open', false)"
      :recipe="recipe"
      :body-class="bodyClass"
      :content-class="contentClass"
      :initial-focus-selector="initialFocusSelector"
    >
      <template v-if="$slots.icon" #icon><slot name="icon" /></template>
      <template #title><slot name="title" /></template>
      <template v-if="$slots.description" #description><slot name="description" /></template>
      <template v-if="$slots.actions" #actions><slot name="actions" /></template>
      <template v-if="$slots.status" #status><slot name="status" /></template>
      <slot />
      <template #footer><slot name="footer" /></template>
    </ProductDialogShell>
  </Dialog>
</template>
