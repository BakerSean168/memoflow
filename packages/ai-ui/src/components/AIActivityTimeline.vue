<template>
  <div
    v-if="activityRows.length || stoppedBadge"
    class="min-w-0 space-y-1 text-xs text-muted-foreground"
    data-testid="ai-agent-activity"
  >
    <!-- Settled turn fold (Worked for / You stopped this response) -->
    <div
      v-if="stoppedBadge"
      class="flex min-w-0 items-center gap-2 px-1 py-0.5"
      data-testid="ai-turn-status"
    >
      <span
        class="inline-flex items-center rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground"
        data-testid="ai-turn-status-badge"
      >
        {{ stoppedBadge.label }}
      </span>
      <span
        v-if="stoppedBadge.elapsedMs !== null"
        class="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground/80"
        data-testid="ai-turn-elapsed"
      >
        {{ formatDuration(stoppedBadge.elapsedMs, locale) }}
      </span>
    </div>

    <template v-for="row in activityRows" :key="row.id">
      <!-- Settled turn fold: the label carries its own duration, as in T3. -->
      <div v-if="row.kind === 'turn-fold'" class="border-b border-border/60 pb-2 pt-0.5">
        <div class="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            :aria-expanded="row.expanded"
            :aria-label="foldLabel(row)"
            data-testid="ai-agent-phase"
            class="flex h-auto min-w-0 cursor-pointer select-none items-center gap-1 px-1 py-0.5 text-sm font-normal leading-relaxed text-muted-foreground tabular-nums hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 [&_svg]:size-3.5"
            @click="emitToggleRun(row.runId, row.expanded)"
          >
            <span class="min-w-0 truncate">{{ foldLabel(row) }}</span>
            <ChevronDown v-if="row.expanded" class="size-3.5 shrink-0" aria-hidden="true" />
            <ChevronRight v-else class="size-3.5 shrink-0" aria-hidden="true" />
          </Button>
        </div>
        <p
          v-if="recoveryVisible(row.runId)"
          class="px-1 pt-0.5 text-xs text-muted-foreground"
          data-testid="ai-agent-recovery"
        >
          {{ t('aiAssistant.activity.recovery') }}
        </p>
      </div>

      <!-- Superseded attempt fold -->
      <Button
        v-else-if="row.kind === 'attempt-fold'"
        type="button"
        variant="ghost"
        size="sm"
        :aria-expanded="row.expanded"
        :aria-label="row.label"
        data-testid="ai-agent-phase"
        class="flex h-auto w-full min-w-0 cursor-pointer items-center justify-start gap-1 px-1 py-0.5 text-sm font-normal leading-relaxed text-muted-foreground hover:bg-transparent hover:text-foreground"
        @click="emitToggleRun(row.runId, row.expanded)"
      >
        <span class="min-w-0 truncate">{{ row.label }}</span>
        <ChevronDown v-if="row.expanded" class="size-3.5 shrink-0" aria-hidden="true" />
        <ChevronRight v-else class="size-3.5 shrink-0" aria-hidden="true" />
      </Button>

      <!-- Live working indicator -->
      <div v-else-if="row.kind === 'working'" class="border-b border-border/60 pb-2 pt-0.5">
        <div
          class="flex min-h-6 min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums"
        >
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="ai-agent-phase"
            class="shrink-0"
            :class="{ 'animate-pulse': !waiting && liveStartedAt !== null }"
          >
            <AITickText :live="workingTickLive" :format="workingLabelAt" />
          </span>
          <span class="min-w-0 break-words text-xs text-muted-foreground/80">
            <AITickText :live="workingTickLive" :format="silenceLabelAt" />
          </span>
        </div>
        <p v-if="waiting" class="px-1 pt-0.5 text-xs text-muted-foreground">
          {{ t('aiAssistant.activity.respond') }}
        </p>
        <p
          v-else-if="recoveryVisible(activeRunId)"
          class="px-1 pt-0.5 text-xs text-muted-foreground"
          data-testid="ai-agent-recovery"
        >
          {{ t('aiAssistant.activity.recovery') }}
        </p>
      </div>

      <!-- Indeterminate tail activity (a failed group stays behind this disclosure) -->
      <component
        :is="row.groupId ? 'button' : 'p'"
        v-else-if="row.kind === 'thinking'"
        :type="row.groupId ? 'button' : undefined"
        :aria-expanded="row.groupId ? row.expanded === true : undefined"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="ai-agent-thinking"
        class="animate-pulse px-1 py-0.5 text-sm leading-relaxed text-muted-foreground"
        :class="row.groupId ? 'w-full cursor-pointer text-left' : ''"
        @click="row.groupId && emitToggleWorkGroup(row.groupId, row.expanded === true)"
      >
        {{ row.label ?? t('aiAssistant.activity.thinking') }}
      </component>

      <!-- Live active work entry and group disclosure -->
      <div
        v-else-if="row.kind === 'work-live'"
        :data-testid="row.groupedEntries.length > 1 ? 'ai-tool-activity' : undefined"
        class="min-w-0"
        :class="row.groupedEntries.length > 1 ? 'rounded-md border border-border/60 p-1' : ''"
      >
        <AIApprovalCard
          v-if="approvalOf(row.entry)"
          :approval="approvalOf(row.entry)!"
          @decision="(approval, decision) => emit('tool-decision', approval, decision)"
        />
        <AIWorkEntryRow v-else :entry="row.entry" :created-at="rowCreatedAt" />
        <p v-if="row.thought" class="px-1 text-xs text-muted-foreground/80">
          {{ liveThought(row.thought) }}
        </p>
        <Button
          v-if="row.groupedEntries.length > 1"
          variant="ghost"
          size="sm"
          class="h-auto px-1 py-0.5 text-xs font-normal"
          :aria-expanded="row.expanded"
          data-testid="ai-work-group-toggle"
          @click="emitToggleWorkGroup(row.groupId, row.expanded)"
        >
          {{ t('aiAssistant.activity.history') }}
          <ChevronDown v-if="row.expanded" class="size-3" /><ChevronRight v-else class="size-3" />
        </Button>
      </div>

      <Button
        v-else-if="row.kind === 'work-toggle'"
        type="button"
        variant="ghost"
        size="sm"
        :aria-expanded="row.expanded"
        data-testid="ai-work-group-toggle"
        class="flex h-auto min-h-6 w-full min-w-0 cursor-pointer justify-start gap-1.5 px-1 py-0.5 text-left text-sm font-normal leading-relaxed text-muted-foreground hover:bg-muted/35 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 [&_svg]:size-3.5"
        @click="emitToggleWorkGroup(row.groupId, row.expanded)"
      >
        <span class="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
          <CircleAlert v-if="row.hasFailure" class="size-3.5 text-destructive" />
          <Search v-else-if="row.summaryKind === 'search'" class="size-3.5" />
          <Eye v-else-if="row.summaryKind === 'read'" class="size-3.5" />
          <SquarePen v-else-if="row.summaryKind === 'edit'" class="size-3.5" />
          <Wrench v-else class="size-3.5" />
        </span>
        <span class="min-w-0 flex-1 truncate">{{ groupSummary(row) }}</span>
        <ChevronRight
          aria-hidden="true"
          class="size-3 shrink-0 text-muted-foreground/75 transition-transform duration-200"
          :class="{ 'rotate-90': row.expanded }"
        />
      </Button>

      <!-- Tool group entries list -->
      <div
        v-else-if="row.kind === 'work'"
        data-testid="ai-agent-history"
        class="rounded-md"
        :class="row.isExpandedToolGroup ? 'max-h-56 overflow-y-auto pl-2 pt-0.5' : 'pl-1'"
      >
        <ol
          v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
          class="space-y-0.5"
          :aria-label="t('aiAssistant.activity.history')"
        >
          <li v-for="entry in row.groupedEntries" :key="entry.id" data-testid="ai-tool-history">
            <AIApprovalCard
              v-if="approvalOf(entry)"
              :approval="approvalOf(entry)!"
              @decision="(approval, decision) => emit('tool-decision', approval, decision)"
            />
            <AIWorkEntryRow v-else :entry="entry" :created-at="rowCreatedAt" />
          </li>
        </ol>
      </div>

      <!-- Images the provider read during the turn -->
      <div
        v-else-if="row.kind === 'viewed-images'"
        class="flex flex-wrap gap-2 px-1 py-0.5"
        data-testid="ai-viewed-images"
      >
        <img
          v-for="image in row.images"
          :key="image.path"
          :src="image.path"
          :alt="image.path"
          class="h-10 w-10 rounded border border-border object-cover"
          loading="lazy"
          decoding="async"
        />
      </div>

      <!-- Context compaction divider -->
      <div
        v-else-if="row.kind === 'context-compaction'"
        role="separator"
        data-testid="ai-context-compaction"
        class="flex items-center gap-2 px-1 py-1 text-xs text-muted-foreground"
      >
        <span class="h-px flex-1 bg-border" aria-hidden="true" />
        <span :class="{ 'animate-pulse': row.active }">{{ row.title ?? row.label }}</span>
        <span class="h-px flex-1 bg-border" aria-hidden="true" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AIWorkEntryRow from './AIWorkEntryRow.vue';
import AIApprovalCard from './AIApprovalCard.vue';
import { Button, DEFAULT_LIST_AUTO_ANIMATE_OPTIONS, vAutoAnimate } from '@memoflow/ui-vue-shadcn';
import AITickText from './AITickText.vue';
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  Search,
  SquarePen,
  Wrench,
} from '@lucide/vue';
import {
  computeRunElapsedMs,
  formatDuration,
  formatWorkingTimer,
  getItemRunTiming,
} from '../composables/agentActivity';
import type { ChatItem, ChatToolApproval } from '../composables/types';
import {
  createParityResolver,
  deriveChatTimelineRowsFromItems,
  type ChatTimelineBoundary,
  type LivePhase,
} from '../t3-parity/chat-items-to-timeline';
import type { MessagesTimelineRow } from '../t3-parity/messages-timeline.logic';
import type { WorkLogEntry } from '../t3-parity/types';

const props = defineProps<{
  /** Ordered rows owned by the parent renderer; nothing is re-derived. */
  rows?: MessagesTimelineRow[];
  /** Canonical slice used only when `rows` is absent (single-item previews). */
  item?: ChatItem;
  timeline?: ChatItem[];
  /** Display metadata derived from the same canonical slice. */
  context?: ChatTimelineBoundary;
}>();

const emit = defineEmits<{
  'toggle-run': [runId: string, currentlyExpanded: boolean];
  'toggle-work-group': [groupId: string, currentlyExpanded: boolean];
  'tool-decision': [approval: ChatToolApproval, decision: 'approve' | 'decline'];
}>();

const { t, te, locale } = useI18n();

const localExpandedRuns = ref(new Set<string>());
const localExpandedGroups = ref(new Set<string>());

const resolver = computed(() =>
  createParityResolver({
    t: (key, params) => (params ? t(key, params) : t(key)),
    te,
    isZh: locale.value.toLowerCase().startsWith('zh'),
  }),
);

function sourceItems(): ChatItem[] {
  if (props.timeline) return [...props.timeline];
  if (props.item) return [props.item];
  return [];
}

const derived = computed(() => {
  if (props.rows) return null;
  return deriveChatTimelineRowsFromItems(
    { timeline: sourceItems(), getRunTiming: getItemRunTiming },
    {
      expandedRunIds: localExpandedRuns.value,
      expandedWorkGroupIds: localExpandedGroups.value,
      resolve: resolver.value,
    },
  );
});

const boundary = computed<ChatTimelineBoundary | null>(
  () => props.context ?? derived.value?.boundary ?? null,
);

const allRows = computed<MessagesTimelineRow[]>(() => props.rows ?? derived.value?.rows ?? []);

const ACTIVITY_KINDS = new Set([
  'work',
  'work-live',
  'work-toggle',
  'working',
  'thinking',
  'turn-fold',
  'attempt-fold',
  'viewed-images',
  'context-compaction',
]);

const activityRows = computed(() => allRows.value.filter((row) => ACTIVITY_KINDS.has(row.kind)));

const rowCreatedAt = computed(() => liveStartedAt.value ?? undefined);

const phase = computed<LivePhase>(() => boundary.value?.phase ?? 'preparing');
const waiting = computed(() => boundary.value?.waiting === true);
const activeRunId = computed(() => boundary.value?.activeRunId ?? null);

const liveStartedAt = computed(() => {
  const iso = boundary.value?.activeTurnStartedAt ?? null;
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
});

const stoppedBadge = computed(() => {
  const context = boundary.value;
  const runId = context?.activeRunId;
  if (!context || !runId) return null;
  const status = context.stoppedStatusByRunId.get(runId);
  if (!status) return null;
  if (allRows.value.some((row) => row.kind === 'turn-fold' && row.runId === runId)) return null;
  return {
    label: t(
      status === 'cancelled'
        ? 'aiAssistant.activity.cancelled'
        : 'aiAssistant.activity.interrupted',
    ),
    elapsedMs: context.elapsedByRunId.get(runId) ?? null,
  };
});

/**
 * MemoFlow keeps its own duration precision in the fold sentence; the T3
 * projection only decides that the row exists and which run it folds.
 */
function foldLabel(row: Extract<MessagesTimelineRow, { kind: 'turn-fold' }>): string {
  const exact = boundary.value?.elapsedByRunId.get(row.runId);
  if (exact === null || exact === undefined) return row.label;
  const duration = formatDuration(exact, locale.value);
  const stopped = boundary.value?.stoppedStatusByRunId.has(row.runId) === true;
  if (stopped) {
    return te('aiAssistant.activity.stoppedDuration')
      ? t('aiAssistant.activity.stoppedDuration', { duration })
      : locale.value.toLowerCase().startsWith('zh')
        ? `你停止了本次回复 · ${duration}`
        : `You stopped this response · ${duration}`;
  }
  return te('aiAssistant.activity.workedForDuration')
    ? t('aiAssistant.activity.workedForDuration', { duration })
    : locale.value.toLowerCase().startsWith('zh')
      ? `工作了 ${duration}`
      : `Worked for ${duration}`;
}

function emitToggleRun(runId: string, currentlyExpanded: boolean) {
  if (props.rows) {
    emit('toggle-run', runId, currentlyExpanded);
    return;
  }
  const next = new Set(localExpandedRuns.value);
  if (currentlyExpanded) next.delete(runId);
  else next.add(runId);
  localExpandedRuns.value = next;
}

function emitToggleWorkGroup(groupId: string, currentlyExpanded: boolean) {
  if (props.rows) {
    emit('toggle-work-group', groupId, currentlyExpanded);
    return;
  }
  const next = new Set(localExpandedGroups.value);
  if (currentlyExpanded) next.delete(groupId);
  else next.add(groupId);
  localExpandedGroups.value = next;
}

const workingTickLive = computed(
  () =>
    !waiting.value &&
    (liveStartedAt.value !== null || boundary.value?.activityUpdatedAt !== undefined),
);

function silenceLabelAt(nowMs: number): string {
  const context = boundary.value;
  if (!context?.isWorking || context.activityUpdatedAt === undefined) return '';
  const elapsed = nowMs - context.activityUpdatedAt;
  const key = elapsed >= 120_000 ? 'silentLong' : elapsed >= 30_000 ? 'silent' : '';
  return key ? `· ${t(`aiAssistant.activity.${key}`)}` : '';
}

function workingLabelAt(nowMs: number): string {
  if (phase.value === 'waiting') return t('aiAssistant.activity.waiting');
  const startedAt = liveStartedAt.value;
  const elapsedMs = computeRunElapsedMs(
    {
      runId: activeRunId.value ?? '',
      startedAt,
      completedAt: null,
      pausedDurationMs: 0,
    },
    nowMs,
  );
  if (elapsedMs !== null) {
    const duration = formatWorkingTimer(elapsedMs, locale.value);
    return te('aiAssistant.activity.workingFor')
      ? t('aiAssistant.activity.workingFor', { duration })
      : locale.value.toLowerCase().startsWith('zh')
        ? `已工作 ${duration}`
        : `Working for ${duration}`;
  }
  return t(`aiAssistant.activity.${phase.value}`);
}

function recoveryVisible(runId: string | null): boolean {
  if (!runId || !boundary.value) return false;
  return !waiting.value && boundary.value.failedRunIds.has(runId);
}

function approvalOf(entry: WorkLogEntry): ChatToolApproval | null {
  const payload = entry.structuredPayload;
  if (payload?.type !== 'approval') return null;
  const approval = (payload as { approval?: ChatToolApproval }).approval;
  return approval ?? null;
}

function liveThought(entry: WorkLogEntry): string {
  return (
    (entry.detail ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

function groupSummary(row: Extract<MessagesTimelineRow, { kind: 'work-toggle' }>): string {
  const count = row.hiddenCount;
  const zh = locale.value.toLowerCase().startsWith('zh');
  const unit: Record<string, [string, string, string]> = {
    read: ['read', 'reads', '次读取'],
    search: ['search', 'searches', '次搜索'],
    edit: ['edit', 'edits', '次编辑'],
    tool: ['tool call', 'tool calls', '次工具调用'],
    mixed: ['tool call', 'tool calls', '次工具调用'],
  };
  const [singular, plural, zhUnit] = unit[row.summaryKind] ?? unit.tool!;
  if (zh) return `共 ${count} ${zhUnit}`;
  const base = `${count} ${count === 1 ? singular : plural}`;
  return row.hasFailure ? `${base} · ${count === 1 ? 'failed' : 'failed'}` : base;
}

defineExpose({ emitToggleRun, emitToggleWorkGroup });
</script>
