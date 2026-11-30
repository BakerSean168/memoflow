<script setup lang="ts">
// Work row hierarchy and disclosure adapted from T3 Code TimelineWorkEntryRow (MIT).
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Ban, Brain, ChevronRight, CircleAlert, Loader2, Wrench } from '@lucide/vue';
import type { AgentActivityRecord } from '../composables/agentActivity';
import { useAIFormatters } from '../composables/useAIFormatters';
import AIMessageContent from './AIMessageContent.vue';

const props = defineProps<{ entry: AgentActivityRecord; createdAt?: number }>();
const { t, te } = useI18n();
const { formatMessageTimestamp, formatMessageTimestampTooltip } = useAIFormatters();
const expanded = ref(false);
const hasDetail = computed(() => Boolean(props.entry.reasoning?.trim() || props.entry.detail));
const failed = computed(() => props.entry.state === 'failed');
const timestamp = computed(() => props.entry.createdAt ?? props.createdAt);
const label = computed(() => {
  const entry = props.entry;
  if (entry.reasoning !== undefined || entry.itemKind === 'reasoning_summary') {
    return t(
      `aiAssistant.activity.${entry.state === 'running' ? 'thinking' : entry.state === 'failed' ? 'thoughtFailed' : entry.state === 'interrupted' ? 'thoughtStopped' : 'thought'}`,
    );
  }
  const key = `aiAssistant.activity.toolNames.${entry.name}`;
  const tool =
    entry.itemKind === 'mcp_tool' || entry.itemKind === 'tool'
      ? entry.name || t('aiAssistant.activity.itemNames.tool')
      : entry.itemKind
        ? t(`aiAssistant.activity.itemNames.${entry.itemKind}`)
        : entry.builtin && te(key)
          ? t(key)
          : entry.name || t('aiAssistant.activity.tool');
  const action =
    entry.itemKind === 'web_search'
      ? 'search'
      : entry.itemKind === 'file_change'
        ? 'edit'
        : entry.itemKind
          ? 'run'
          : /search|query|grep|find/i.test(entry.name)
            ? 'search'
            : /read|list|overview|summary|upcoming|conflicts|fetch|get/i.test(entry.name)
              ? 'read'
              : /edit|write|create|update|delete|patch/i.test(entry.name)
                ? 'edit'
                : 'run';
  const state =
    entry.state === 'running'
      ? 'running'
      : entry.state === 'failed'
        ? 'failed'
        : entry.state === 'denied'
          ? 'denied'
          : entry.state === 'interrupted'
            ? 'interrupted'
            : 'completed';
  return t(`aiAssistant.activity.verbs.${action}.${state}`, { tool });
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
        <Loader2 v-else-if="entry.state === 'running'" class="size-3.5 animate-spin" />
        <Ban
          v-else-if="entry.state === 'denied' || entry.state === 'interrupted'"
          class="size-3.5"
        />
        <Brain
          v-else-if="entry.reasoning !== undefined || entry.itemKind === 'reasoning_summary'"
          class="size-3.5"
        />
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
        v-if="entry.reasoning"
        :content="entry.reasoning"
        :generating="entry.state === 'running'"
        muted
      />
      <pre
        v-else-if="entry.detail?.kind === 'command'"
        class="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-muted/35 p-2 font-mono text-xs"
        >{{ entry.detail.command }}</pre>
      <p v-else-if="entry.detail?.kind === 'result'">
        {{ t('aiAssistant.activity.resultCount', { count: entry.detail.resultCount }) }}
      </p>
      <div v-else-if="entry.detail?.kind === 'search'">
        <p v-if="entry.detail.query" class="break-words">{{ entry.detail.query }}</p>
        <p>{{ t('aiAssistant.activity.resultCount', { count: entry.detail.resultCount }) }}</p>
      </div>
      <p v-else-if="entry.detail?.kind === 'tool'">{{ entry.detail.name }}</p>
      <p v-else-if="entry.detail?.kind === 'file'">
        {{ t('aiAssistant.activity.fileCount', { count: entry.detail.changeCount ?? 0 }) }}
      </p>
      <p
        v-if="entry.truncated || entry.detail?.truncated"
        class="pt-1 text-muted-foreground"
        role="note"
      >
        {{ t('aiAssistant.activity.truncated') }}
      </p>
    </div>
  </div>
</template>
