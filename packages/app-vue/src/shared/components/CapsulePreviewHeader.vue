<script setup lang="ts">
defineProps<{
  title: string;
  subtitle?: string;
}>();

defineSlots<{
  badge?: () => unknown;
  /** Icon-led replacement for the textual subtitle (today marker). */
  subtitle?: () => unknown;
  summary?: () => unknown;
  /** Inline header action rendered beside the summary (e.g. 查看全部). */
  action?: () => unknown;
  actions?: () => unknown;
  default?: () => unknown;
}>();
</script>

<template>
  <div
    class="min-h-11 shrink-0 border-b border-[hsl(var(--border-subtle))] pb-2"
    data-capsule-preview-header
  >
    <div class="flex min-w-0 items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex min-w-0 items-center gap-2">
          <p class="truncate text-xs font-semibold text-foreground">{{ title }}</p>
          <slot name="badge" />
        </div>
        <p
          v-if="subtitle || $slots.subtitle"
          class="mt-0.5 truncate text-[11px] font-normal leading-4 text-muted-foreground"
        >
          <slot name="subtitle">{{ subtitle }}</slot>
        </p>
      </div>
      <!-- `action` sits beside the summary in the same right cluster, so the
           task card's 查看全部 aligns with its `完成 / 总数` count on one row
           (and shares the same right edge as every other capsule card header). -->
      <div
        v-if="$slots.summary || $slots.action || $slots.actions"
        class="flex shrink-0 items-center gap-1.5 self-start"
      >
        <span
          v-if="$slots.summary"
          class="rounded-md bg-muted/60 px-2 py-0.5 text-[11px] font-normal tabular-nums text-muted-foreground"
          data-capsule-preview-summary
          ><slot name="summary"
        /></span>
        <slot name="action" />
        <slot name="actions" />
      </div>
    </div>

    <slot />
  </div>
</template>
