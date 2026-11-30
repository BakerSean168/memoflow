<script setup lang="ts">
// Work row hierarchy and disclosure adapted from T3 Code TimelineWorkEntryRow (MIT).
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Ban, Brain, ChevronRight, CircleAlert, Eye, Loader2, Search, SquarePen, Wrench } from '@lucide/vue';
import type { AgentActivityRecord } from '../composables/agentActivity';
import type { WorkLogEntry } from '../t3-parity/types';
import { useAIFormatters } from '../composables/useAIFormatters';
import AIMessageContent from './AIMessageContent.vue';

const props = defineProps<{ entry: AgentActivityRecord | WorkLogEntry; createdAt?: number }>();
const { t, te } = useI18n();
const { formatMessageTimestamp, formatMessageTimestampTooltip } = useAIFormatters();
const expanded = ref(false);

const state = computed(() => {
  const e = props.entry as WorkLogEntry & AgentActivityRecord;
  if (e.toolLifecycleStatus) {
    return e.toolLifecycleStatus === 'inProgress'
      ? 'running'
      : e.toolLifecycleStatus === 'failed'
        ? 'failed'
        : e.toolLifecycleStatus === 'declined'
          ? 'denied'
          : e.toolLifecycleStatus === 'stopped'
            ? 'interrupted'
            : 'completed';
  }
  return e.state ?? 'completed';
});

const isReasoning = computed(() => {
  const e = props.entry as WorkLogEntry & AgentActivityRecord;
  return (
    e.itemType === 'reasoning' ||
    e.tone === 'thinking' ||
    e.reasoning !== undefined ||
    e.itemKind === 'reasoning_summary'
  );
});

const reasoningText = computed(() => {
  const e = props.entry as WorkLogEntry & AgentActivityRecord;
  return e.reasoning || (isReasoning.value ? e.detail : undefined);
});

const hasDetail = computed(() => {
  const e = props.entry as WorkLogEntry & AgentActivityRecord;
  return Boolean(
    reasoningText.value?.trim() ||
      e.command?.trim() ||
      (typeof e.detail === 'string' && e.detail.trim()) ||
      (typeof e.detail === 'object' && e.detail !== null)
  );
});

const failed = computed(() => state.value === 'failed');
const timestamp = computed(() => {
  const e = props.entry as WorkLogEntry & AgentActivityRecord;
  if (typeof e.createdAt === 'number') return e.createdAt;
  if (typeof e.createdAt === 'string') {
    const parsed = Date.parse(e.createdAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return props.createdAt;
});

const label = computed(() => {
  const entry = props.entry as WorkLogEntry & AgentActivityRecord;
  if (isReasoning.value) {
    return t(
      `aiAssistant.activity.${state.value === 'running' ? 'thinking' : state.value === 'failed' ? 'thoughtFailed' : state.value === 'interrupted' ? 'thoughtStopped' : 'thought'}`,
    );
  }
  if (entry.toolTitle) {
    return entry.toolTitle;
  }
  if (entry.label && entry.label !== 'Tool' && entry.label !== 'Thought') {
    return entry.label;
  }
  const name = entry.name || (entry.itemType as string) || '';
  const key = `aiAssistant.activity.toolNames.${name}`;
  const tool =
    entry.itemKind === 'mcp_tool' || entry.itemKind === 'tool'
      ? name || t('aiAssistant.activity.itemNames.tool')
      : entry.itemKind
        ? t(`aiAssistant.activity.itemNames.${entry.itemKind}`)
        : entry.builtin && te(key)
          ? t(key)
          : name || t('aiAssistant.activity.tool');
  const action =
    entry.itemKind === 'web_search' || entry.itemType === 'web_search'
      ? 'search'
      : entry.itemKind === 'file_change' || entry.itemType === 'file_change'
        ? 'edit'
        : entry.itemKind
          ? 'run'
          : /search|query|grep|find/i.test(name)
            ? 'search'
            : /read|list|overview|summary|upcoming|conflicts|fetch|get/i.test(name)
              ? 'read'
              : /edit|write|create|update|delete|patch/i.test(name)
                ? 'edit'
                : 'run';
  return t(`aiAssistant.activity.verbs.${action}.${state.value}`, { tool });
});
</script>

<template>
  <div
    class="group/work min-w-0 rounded-md text-xs leading-relaxed"
    :class="failed ? 'border border-destructive/30 bg-destructive/5' : ''"
    :data-failed="failed || undefined"
  >
    <component
      :is="hasDetail ? 'button' : 'div'"
      :type="hasDetail ? 'button' : undefined"
      :aria-expanded="hasDetail ? expanded : undefined"
      :aria-label="failed ? t('aiAssistant.activity.toolFailed', { label }) : undefined"
      class="flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :class="hasDetail ? 'cursor-pointer hover:bg-muted/35' : ''"
      data-testid="ai-work-entry"
      @click="hasDetail && (expanded = !expanded)"
    >
      <span class="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
        <CircleAlert v-if="failed" class="size-3.5 text-destructive" />
        <Loader2 v-else-if="state === 'running'" class="size-3.5 animate-spin" />
        <Ban
          v-else-if="state === 'denied' || state === 'interrupted'"
          class="size-3.5"
        />
        <Brain
          v-else-if="isReasoning"
          class="size-3.5"
        />
        <Search v-else-if="(entry as WorkLogEntry).itemType === 'web_search' || (entry as AgentActivityRecord).itemKind === 'web_search'" class="size-3.5" />
        <SquarePen v-else-if="(entry as WorkLogEntry).itemType === 'file_change' || (entry as AgentActivityRecord).itemKind === 'file_change'" class="size-3.5" />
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
        class="size-3 shrink-0"
        :class="{ 'rotate-90': expanded }"
        aria-hidden="true"
      />
    </component>
    <div
      v-if="hasDetail && expanded"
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
        v-else-if="(entry as AgentActivityRecord).detail?.kind === 'command' || (entry as WorkLogEntry).command"
        class="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted/35 p-2 font-mono text-xs"
        >{{ (entry as WorkLogEntry).command ?? ((entry as AgentActivityRecord).detail as any)?.command }}</pre>
      <p v-else-if="(entry as AgentActivityRecord).detail?.kind === 'result'">
        {{ t('aiAssistant.activity.resultCount', { count: ((entry as AgentActivityRecord).detail as any).resultCount }) }}
      </p>
      <div v-else-if="(entry as AgentActivityRecord).detail?.kind === 'search'">
        <p v-if="((entry as AgentActivityRecord).detail as any).query" class="break-words">{{ ((entry as AgentActivityRecord).detail as any).query }}</p>
        <p>{{ t('aiAssistant.activity.resultCount', { count: ((entry as AgentActivityRecord).detail as any).resultCount }) }}</p>
      </div>
      <p v-else-if="(entry as AgentActivityRecord).detail?.kind === 'tool'">{{ ((entry as AgentActivityRecord).detail as any).name }}</p>
      <p v-else-if="(entry as AgentActivityRecord).detail?.kind === 'file'">
        {{ t('aiAssistant.activity.fileCount', { count: ((entry as AgentActivityRecord).detail as any).changeCount ?? 0 }) }}
      </p>
      <p v-else-if="typeof (entry as WorkLogEntry).detail === 'string'">
        {{ (entry as WorkLogEntry).detail }}
      </p>
      <p
        v-if="(entry as AgentActivityRecord).truncated || ((entry as AgentActivityRecord).detail as any)?.truncated"
        class="pt-1 text-muted-foreground"
        role="note"
      >
        {{ t('aiAssistant.activity.truncated') }}
      </p>
    </div>
  </div>
</template>
