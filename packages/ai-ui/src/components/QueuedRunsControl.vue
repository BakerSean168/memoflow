<script setup lang="ts">
// Vue port of T3 Code e783df705 apps/web/src/components/chat/QueuedRunsControl.tsx.
// Only the local queue owns edits and delivery. No promotion into a running turn.
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, ChevronUp, Pencil, X } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { useQueuedTurn } from '../composables/useQueuedTurn';

const props = defineProps<{
  queuedTurn: ReturnType<typeof useQueuedTurn>;
  editBlockedReason: string | null;
}>();
const emit = defineEmits<{ focusComposer: [] }>();
const { t } = useI18n();
const queueListId = useId();
const showAll = ref(false);
// A longer queue shows its first messages and a button that shows the rest.
const QUEUE_VISIBLE_ROWS = 3;

const items = computed(() => props.queuedTurn.entries.value);
const collapsible = computed(() => items.value.length > QUEUE_VISIBLE_ROWS);
const visibleItems = computed(() =>
  collapsible.value && !showAll.value ? items.value.slice(0, QUEUE_VISIBLE_ROWS - 1) : items.value,
);
function moveDown(id: string, position: number) {
  const lastCollapsedRow =
    collapsible.value && !showAll.value && position === visibleItems.value.length - 1;
  if (lastCollapsedRow) showAll.value = true;
  void props.queuedTurn.move(id, 1);
}
async function edit(id: string) {
  if (props.editBlockedReason !== null) return;
  if (await props.queuedTurn.edit(id)) emit('focusComposer');
}
function editLatest() {
  const latest = items.value[items.value.length - 1];
  if (!latest || props.editBlockedReason !== null) return;
  showAll.value = true;
  void edit(latest.id);
}
defineExpose({ editLatest });
</script>

<template>
  <section
    data-thread-queue="true"
    :aria-label="t('aiAssistant.composer.queueActive')"
    class="pointer-events-auto mx-auto flex max-w-3xl flex-col gap-1 px-3 py-1 text-xs"
    data-testid="queued-turn"
  >
    <span v-if="queuedTurn.enqueueBlocked.value" role="status">
      {{ t('aiAssistant.composer.queueBlocked') }}
    </span>
    <template v-if="queuedTurn.item.value">
      <span role="status" class="text-muted-foreground">
        {{
          t(
            queuedTurn.item.value.turn
              ? 'aiAssistant.composer.queueActive'
              : 'aiAssistant.composer.queueHeld',
          )
        }}
        · {{ items.length }} / {{ queuedTurn.capacity }}
        <small v-if="!queuedTurn.item.value.token">{{
          t('aiAssistant.composer.queueWindowOnly')
        }}</small>
      </span>
      <ol :id="queueListId" class="flex max-h-52 flex-col items-end gap-3 overflow-y-auto">
        <li
          v-for="(entry, index) in visibleItems"
          :key="entry.id"
          class="group/queued flex w-full flex-col items-end gap-1"
          :aria-label="
            t('aiAssistant.composer.queuePosition', { position: index + 1, total: items.length })
          "
          :aria-posinset="index + 1"
          :aria-setsize="items.length"
        >
          <span
            dir="auto"
            class="flex min-w-0 max-w-4/5 flex-col rounded-2xl border border-dashed border-muted-foreground/40 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-muted-foreground"
            >{{ entry.text }}</span
          >
          <div class="flex items-center gap-0.5 pe-1 text-xs text-muted-foreground">
            <span
              v-if="items.length > 1"
              class="flex opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100"
            >
              <Button
                size="icon-xs"
                variant="ghost"
                :disabled="index === 0"
                :title="t('menu.moveUp')"
                :aria-label="t('menu.moveUp')"
                @click="queuedTurn.move(entry.id, -1)"
                ><ChevronUp aria-hidden="true"
              /></Button>
              <Button
                size="icon-xs"
                variant="ghost"
                :disabled="index === items.length - 1"
                :title="t('menu.moveDown')"
                :aria-label="t('menu.moveDown')"
                @click="moveDown(entry.id, index)"
                ><ChevronDown aria-hidden="true"
              /></Button>
            </span>
            <Button
              size="icon-xs"
              :aria-label="t('aiAssistant.composer.queueEdit')"
              variant="ghost"
              :disabled="editBlockedReason !== null"
              :title="
                editBlockedReason ??
                (index === items.length - 1
                  ? t('aiAssistant.composer.queueEdit') + ' (Alt+↑)'
                  : t('aiAssistant.composer.queueEdit'))
              "
              @click="edit(entry.id)"
              ><Pencil aria-hidden="true"
            /></Button>
            <Button
              size="icon-xs"
              variant="ghost"
              :aria-label="t('aiAssistant.composer.queueRemove')"
              :title="t('aiAssistant.composer.queueRemove')"
              @click="queuedTurn.removeEntry(entry.id)"
              ><X aria-hidden="true"
            /></Button>
          </div>
        </li>
      </ol>
      <Button
        v-if="collapsible"
        type="button"
        variant="ghost"
        size="sm"
        class="h-auto shrink-0 gap-1 self-end px-1 py-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
        data-testid="queue-toggle"
        :aria-expanded="showAll"
        :aria-controls="queueListId"
        @pointerdown.prevent
        @click="showAll = !showAll"
      >
        {{
          showAll
            ? t('aiAssistant.composer.queueLess')
            : t('aiAssistant.composer.queueAll', { count: items.length })
        }}
        <ChevronDown
          aria-hidden="true"
          class="size-3.5 transition-transform duration-150 motion-reduce:transition-none"
          :class="{ 'rotate-180': showAll }"
        />
      </Button>
    </template>
    <Button
      v-if="queuedTurn.canQueue.value"
      class="ml-auto"
      size="sm"
      variant="outline"
      data-testid="queue-add"
      :title="t('aiAssistant.composer.queueLocalHint')"
      @click="queuedTurn.enqueue"
    >
      {{ t('aiAssistant.composer.queueAdd') }}
    </Button>
  </section>
</template>
