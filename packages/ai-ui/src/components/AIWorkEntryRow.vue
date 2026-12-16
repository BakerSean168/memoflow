<script setup lang="ts">
// Work row hierarchy and disclosure adapted from T3 Code TimelineWorkEntryRow (MIT).
// The row consumes only the T3-parity `WorkLogEntry`; it never re-derives rows.
import { computed, ref, useId } from 'vue';
import { useWorkEntryLabels } from '../composables/useWorkEntryLabels';
import { useI18n } from 'vue-i18n';
import {
  Ban,
  Brain,
  ChevronRight,
  CircleAlert,
  Loader2,
  Search,
  SquarePen,
  Wrench,
} from '@lucide/vue';
import type { WorkLogEntry } from '../t3-parity/types';
import { DEFAULT_LIST_AUTO_ANIMATE_OPTIONS, vAutoAnimate } from '@memoflow/ui-vue-shadcn';
import { useAIFormatters } from '../composables/useAIFormatters';
import AIMessageContent from './AIMessageContent.vue';

const props = defineProps<{ entry: WorkLogEntry; createdAt?: number }>();
const { t } = useI18n();
const { formatMessageTimestamp, formatMessageTimestampTooltip } = useAIFormatters();
const expanded = ref(false);
const detailId = useId();

const { describeWorkEntry } = useWorkEntryLabels();
const description = computed(() => describeWorkEntry(props.entry));
const state = computed(() => description.value.state);
const isReasoning = computed(() => description.value.isReasoning);
const isSearch = computed(() => description.value.isSearch);
const isFileChange = computed(() => description.value.isFileChange);
const command = computed(() => description.value.command);
const label = computed(() => description.value.label);

const reasoningText = computed(() => (isReasoning.value ? (props.entry.detail ?? '') : ''));

const payload = computed(() => props.entry.structuredPayload ?? null);

const searchQuery = computed(() => {
  const value = payload.value?.['query'];
  return typeof value === 'string' ? value : '';
});

const resultCount = computed(() => {
  const value = (payload.value?.['resultCount'] ?? payload.value?.['hits'] ?? null) as unknown;
  return typeof value === 'number' ? value : null;
});

const changeCount = computed(() => {
  const value = payload.value?.['changeCount'];
  return typeof value === 'number' ? value : null;
});

const nativeSearch = computed(() => payload.value?.['kind'] === 'search');

const hasDetail = computed(
  () =>
    Boolean(reasoningText.value.trim()) ||
    Boolean(command.value.trim()) ||
    nativeSearch.value ||
    Boolean(searchQuery.value) ||
    resultCount.value !== null ||
    isFileChange.value ||
    Boolean(payload.value?.name) ||
    Boolean(props.entry.detail?.trim()),
);

const failed = computed(() => state.value === 'failed');

const truncated = computed(() => payload.value?.['truncated'] === true);

const timestamp = computed(() => {
  const parsed = Date.parse(props.entry.createdAt);
  return Number.isNaN(parsed) ? props.createdAt : parsed;
});
</script>

<template>
  <div
    v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
    class="group/work min-w-0 rounded-md text-xs leading-relaxed"
    :class="failed ? 'border border-destructive/30 bg-destructive/5' : ''"
    :data-failed="failed || undefined"
  >
    <component
      :is="hasDetail ? 'button' : 'div'"
      :type="hasDetail ? 'button' : undefined"
      :aria-expanded="hasDetail ? expanded : undefined"
      :aria-controls="hasDetail && expanded ? detailId : undefined"
      :aria-label="failed ? t('aiAssistant.activity.toolFailed', { label }) : undefined"
      class="flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :class="hasDetail ? 'cursor-pointer hover:bg-muted/35' : ''"
      data-testid="ai-work-entry"
      @click="hasDetail && (expanded = !expanded)"
    >
      <span class="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
        <CircleAlert v-if="failed" class="size-3.5 text-destructive" />
        <Loader2 v-else-if="state === 'running'" class="size-3.5 animate-spin" />
        <Ban v-else-if="state === 'denied' || state === 'interrupted'" class="size-3.5" />
        <Brain v-else-if="isReasoning" class="size-3.5" />
        <Search v-else-if="isSearch" class="size-3.5" />
        <SquarePen v-else-if="isFileChange" class="size-3.5" />
        <Wrench v-else class="size-3.5" />
      </span>
      <span
        data-thread-find-text
        class="min-w-0 flex-1 truncate"
        :class="failed ? 'font-medium text-destructive' : ''"
        >{{ label }}</span
      >
      <time
        v-if="timestamp !== undefined"
        :datetime="new Date(timestamp).toISOString()"
        :title="formatMessageTimestampTooltip(timestamp)"
        class="shrink-0 tabular-nums text-muted-foreground/80 sm:opacity-0 sm:group-hover/work:opacity-100 sm:group-focus-within/work:opacity-100"
        data-testid="ai-work-timestamp"
        >{{ formatMessageTimestamp(timestamp) }}</time
      >
      <ChevronRight
        v-if="hasDetail"
        class="size-3 shrink-0 transition-transform duration-200"
        :class="{ 'rotate-90': expanded }"
        aria-hidden="true"
      />
    </component>
    <div
      v-if="hasDetail && expanded"
      :id="detailId"
      class="ms-2 min-w-0 border-s border-border ps-3 py-1"
      data-testid="ai-work-detail"
    >
      <AIMessageContent
        v-if="reasoningText"
        :content="reasoningText"
        :generating="state === 'running'"
        muted
      />
      <pre
        v-else-if="command"
        class="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted/35 p-2 font-mono text-xs"
        >{{ command }}</pre>
      <div v-else-if="nativeSearch || searchQuery || resultCount !== null">
        <p v-if="searchQuery" class="break-words">{{ searchQuery }}</p>
        <p v-if="resultCount !== null">
          {{ t('aiAssistant.activity.resultCount', { count: resultCount }) }}
        </p>
        <p v-else-if="nativeSearch">{{ t('aiAssistant.activity.resultCountUnavailable') }}</p>
      </div>
      <p v-else-if="isFileChange && changeCount === null">
        {{ t('aiAssistant.activity.fileCountUnavailable') }}
      </p>
      <p v-else-if="isFileChange && changeCount !== null">
        {{ t('aiAssistant.activity.fileCount', { count: changeCount }) }}
      </p>
      <p v-else-if="payload?.name">{{ String(payload.name) }}</p>
      <p v-else-if="entry.detail">{{ entry.detail }}</p>
      <p v-if="truncated" class="pt-1 text-muted-foreground" role="note">
        {{ t('aiAssistant.activity.truncated') }}
      </p>
    </div>
  </div>
</template>
