<template>
  <DialogContent
    :class="
      cn(
        'flex min-h-0 flex-col gap-0 overflow-hidden rounded-2xl border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-overlay))] p-0',
        sizeClass,
        heightClass,
        contentClass,
      )
    "
    :style="safeAreaStyle"
    :data-testid="testId"
    :data-product-dialog-recipe="recipe"
    @open-auto-focus="handleOpenAutoFocus"
    @close-auto-focus="handleCloseAutoFocus"
    @interact-outside="handleInteractOutside"
  >
    <DialogHeader
      v-if="!headerless"
      class="shrink-0 border-b border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.5)] px-5 py-4 text-left"
    >
      <div class="flex min-w-0 items-start justify-between gap-4">
        <div class="flex min-w-0 items-start gap-3">
          <slot name="icon" />
          <div class="min-w-0" :class="$slots.description ? 'space-y-1' : ''">
            <DialogTitle class="text-[16px] font-semibold tracking-[-0.015em]">
              <slot name="title" />
            </DialogTitle>
            <DialogDescription
              v-if="$slots.description"
              class="text-[12px] leading-5 text-[hsl(var(--foreground-muted))]"
              data-testid="product-dialog-description"
            >
              <slot name="description" />
            </DialogDescription>
            <DialogDescription v-else class="sr-only">
              <slot name="title" />
            </DialogDescription>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <div
            v-if="$slots.actions"
            class="flex items-center gap-2"
            data-testid="product-dialog-header-actions"
          >
            <slot name="actions" />
          </div>
          <Button
            variant="ghost"
            size="icon"
            :disabled="closeDisabled"
            :data-testid="`${testId}-close`"
            :aria-label="closeLabel"
            @click="emit('request-close')"
            class="size-8 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X class="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </DialogHeader>
    <!-- Headerless dialogs (settings, Issue #927) render their own header row and
         close control; the accessible name and description still come from the
         title slot, so no dialog loses its label. -->
    <template v-else>
      <DialogTitle class="sr-only"><slot name="title" /></DialogTitle>
      <DialogDescription class="sr-only"><slot name="title" /></DialogDescription>
    </template>

    <slot name="status" />

    <div
      :class="cn('min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable px-5 py-4', bodyClass)"
      data-testid="product-dialog-body"
    >
      <slot />
    </div>

    <DialogFooter
      v-if="$slots.footer"
      class="sticky bottom-0 z-10 shrink-0 gap-2 border-t border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.72)] px-5 py-3 backdrop-blur-sm sm:gap-2"
      data-testid="product-dialog-footer"
    >
      <slot name="footer" />
    </DialogFooter>
  </DialogContent>
</template>

<script setup lang="ts">
import { computed, nextTick, watch, type HTMLAttributes } from 'vue';
import { X } from '@lucide/vue';
import {
  Button,
  cn,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@memoflow/ui-vue-shadcn';

const props = withDefaults(
  defineProps<{
    open: boolean;
    testId: string;
    closeDisabled?: boolean;
    /** Drop the built-in title bar; the slotted content owns its own header row. */
    headerless?: boolean;
    /** Accessible label supplied by localized consumers; safe without a global i18n plugin. */
    closeLabel?: string;
    recipe?: 'form' | 'inspect' | 'config' | 'workspace';
    size?: 'sm' | 'md' | 'lg';
    heightMode?: 'content' | 'workspace';
    contentClass?: HTMLAttributes['class'];
    bodyClass?: HTMLAttributes['class'];
    initialFocusSelector?: string;
    preventInteractOutside?: boolean;
  }>(),
  {
    recipe: 'form',
    closeDisabled: false,
    headerless: false,
    closeLabel: 'Close',
    contentClass: undefined,
    bodyClass: undefined,
    initialFocusSelector: undefined,
    preventInteractOutside: false,
  },
);

const emit = defineEmits<{ 'request-close': [] }>();
const resolvedSize = computed<'sm' | 'md' | 'lg'>(() => {
  if (props.size) return props.size;
  return props.recipe === 'inspect' ? 'sm' : props.recipe === 'workspace' ? 'lg' : 'md';
});

const resolvedHeightMode = computed<'content' | 'workspace'>(() => {
  if (props.heightMode) return props.heightMode;
  return props.recipe === 'workspace' ? 'workspace' : 'content';
});

const sizeClass = computed(
  () =>
    ({
      sm: 'sm:max-w-[440px]',
      md: 'sm:max-w-[680px]',
      lg: 'sm:max-w-[960px]',
    })[resolvedSize.value],
);

const heightClass = computed(
  () =>
    ({
      content: 'max-h-[min(90vh,760px)]',
      workspace: 'h-[calc(100dvh-2rem)] max-h-[1100px] sm:h-[calc(100dvh-3rem)]',
    })[resolvedHeightMode.value],
);

/**
 * Near-full-screen workspace dialogs are centered on the viewport; on a mobile
 * WebView that draws behind the system bars (edge-to-edge) that would put the
 * dialog header under the status bar. Keep the same 1rem breathing room inside
 * the safe area instead: center on the safe-area box and cap the height by the
 * inset total. `env()` is 0px on desktop and Web browsers, so the style is a
 * no-op there. A caller that overrides the dialog box through `contentClass`
 * (full-screen settings dialog, 85vh desktop settings) owns its own safe-area.
 */
const safeAreaStyle = computed<Record<string, string> | undefined>(() => {
  if (resolvedHeightMode.value !== 'workspace' || props.contentClass) return undefined;
  return {
    top: 'calc(50% + (env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)) / 2)',
    maxHeight:
      'min(1100px, calc(100dvh - 2rem - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)))',
  };
});

let returnFocus: HTMLElement | null = null;

function handleOpenAutoFocus(event: Event): void {
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!props.initialFocusSelector) return;

  event.preventDefault();
  scheduleInitialFocus();
}

function handleCloseAutoFocus(event: Event): void {
  // Route-controlled owner dialogs have no DialogTrigger registered with Reka.
  if (!event.defaultPrevented && returnFocus?.isConnected && returnFocus !== document.body) {
    event.preventDefault();
    returnFocus.focus({ preventScroll: true });
  }
  returnFocus = null;
}

function handleInteractOutside(event: Event): void {
  if (props.preventInteractOutside) {
    event.preventDefault();
  }
}

function scheduleInitialFocus(): void {
  const selector = props.initialFocusSelector;
  if (!selector) return;

  void nextTick(() => {
    requestAnimationFrame(() => {
      if (!props.open) return;
      const dialog = document.querySelector<HTMLElement>(`[data-testid="${props.testId}"]`);
      dialog?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    });
  });
}

watch(
  () => props.open,
  (open) => {
    if (open) scheduleInitialFocus();
  },
  { flush: 'post', immediate: true },
);
</script>
