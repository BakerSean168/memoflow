<template>
  <div
    v-if="activityRows.length"
    class="min-w-0 space-y-1 text-xs text-muted-foreground"
    data-testid="ai-agent-activity"
  >
    <template v-for="row in activityRows" :key="row.id">
      <!-- Settled turn fold (Worked for / You stopped this response / Failed / Interrupted) -->
      <div v-if="row.kind === 'turn-fold'" class="border-b border-border/60 pb-2 pt-0.5">
        <div class="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            :aria-expanded="row.expanded"
            :aria-label="foldAriaLabel(row)"
            data-testid="ai-agent-phase"
            class="flex h-auto min-w-0 cursor-pointer select-none items-center gap-1 px-1 py-0.5 text-sm font-normal leading-relaxed text-muted-foreground tabular-nums hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 [&_svg]:size-3.5"
            @click="emitToggleTurn(row.turnKey, row.expanded)"
          >
            <span class="min-w-0 truncate">{{ foldLabel(row) }}</span>
            <ChevronDown v-if="row.expanded" class="size-3.5 shrink-0" aria-hidden="true" />
            <ChevronRight v-else class="size-3.5 shrink-0" aria-hidden="true" />
          </Button>
          <span
            v-if="row.elapsedMs !== null"
            class="ms-auto shrink-0 pe-0.5 text-xs tabular-nums text-muted-foreground/80"
            data-testid="ai-turn-elapsed"
          >
            {{ formatDuration(row.elapsedMs, locale) }}
          </span>
        </div>
        <p
          v-if="recoveryVisible(row.turn)"
          class="px-1 pt-0.5 text-xs text-muted-foreground"
          data-testid="ai-agent-recovery"
        >
          {{ t('aiAssistant.activity.recovery') }}
        </p>
      </div>

      <!-- Settled turn that stays unfolded: a stop or business interruption is a status badge -->
      <div
        v-else-if="row.kind === 'turn-status'"
        class="flex min-w-0 items-center gap-2 px-1 py-0.5"
        data-testid="ai-turn-status"
      >
        <span
          class="inline-flex items-center rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground"
          data-testid="ai-turn-status-badge"
        >
          {{ turnStatusLabel(row) }}
        </span>
        <span
          v-if="row.elapsedMs !== null"
          class="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground/80"
          data-testid="ai-turn-elapsed"
        >
          {{ formatDuration(row.elapsedMs, locale) }}
        </span>
      </div>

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
            :class="{ 'animate-pulse': row.phase !== 'waiting' && row.startedAt !== null }"
          >
            {{ workingLabel(row) }}
          </span>
          <span v-if="silenceKey(row)" class="min-w-0 break-words text-xs text-muted-foreground/80">
            · {{ t(`aiAssistant.activity.${silenceKey(row)}`) }}
          </span>
        </div>
        <p v-if="row.isWaiting" class="px-1 pt-0.5 text-xs text-muted-foreground">
          {{ t('aiAssistant.activity.respond') }}
        </p>
        <p
          v-else-if="recoveryVisible(row.turn)"
          class="px-1 pt-0.5 text-xs text-muted-foreground"
          data-testid="ai-agent-recovery"
        >
          {{ t('aiAssistant.activity.recovery') }}
        </p>
      </div>

      <!-- Indeterminate tail activity -->
      <p
        v-else-if="row.kind === 'thinking'"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="ai-agent-thinking"
        class="animate-pulse px-1 py-0.5 text-sm leading-relaxed text-muted-foreground"
      >
        {{ t('aiAssistant.activity.thinking') }}
      </p>

      <!-- Live active tool row -->
      <Button
        v-else-if="row.kind === 'work-live'"
        type="button"
        variant="ghost"
        size="sm"
        :aria-expanded="row.expanded"
        data-testid="ai-tool-activity"
        class="flex h-auto min-h-6 w-full min-w-0 cursor-pointer justify-start gap-1.5 px-1 py-0.5 text-left text-sm font-normal leading-relaxed hover:bg-muted/35 hover:text-current focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 [&_svg]:size-3.5"
        @click="emitToggleWorkGroup(row.groupId, row.expanded)"
      >
        <span class="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
          <Loader2
            v-if="row.entry.state === 'running' && row.active"
            class="size-3.5 animate-spin text-primary"
          />
          <X v-else-if="row.entry.state === 'failed'" class="size-3.5 text-destructive" />
          <Check v-else class="size-3.5 text-muted-foreground" />
        </span>
        <span
          class="min-w-0 flex-1 truncate"
          :class="row.entry.state === 'failed' ? 'text-destructive' : 'text-foreground/85'"
        >
          {{ toolLabel(row.entry) }} · {{ stateLabel(row.entry.state) }}
        </span>
        <ChevronRight
          v-if="row.groupedEntries.length > 0"
          aria-hidden="true"
          class="size-3 shrink-0 text-muted-foreground/75 transition-transform duration-200"
          :class="{ 'rotate-90': row.expanded }"
        />
      </Button>

      <!-- Settled tool group toggle -->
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
        <span class="min-w-0 flex-1 truncate">{{ workToggleSummary(row) }}</span>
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
        <ol class="space-y-0.5" :aria-label="t('aiAssistant.activity.history')">
          <li
            v-for="call in row.groupedEntries"
            :key="call.id"
            data-testid="ai-tool-history"
            class="flex min-h-5 min-w-0 items-start gap-1.5 py-0.5 text-xs leading-relaxed"
            :class="call.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'"
          >
            <span
              class="mt-0.5 flex size-3.5 shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              <Loader2 v-if="call.state === 'running'" class="size-3 animate-spin text-primary" />
              <X v-else-if="call.state === 'failed'" class="size-3 text-destructive" />
              <Ban
                v-else-if="call.state === 'denied' || call.state === 'interrupted'"
                class="size-3 text-amber-600 dark:text-amber-400"
              />
              <Check v-else class="size-3 text-muted-foreground/80" />
            </span>
            <span class="min-w-0 flex-1 break-words">
              {{ toolLabel(call) }} · {{ stateLabel(call.state) }}
            </span>
          </li>
        </ol>
      </div>

      <!-- Tool approval -->
      <section
        v-else-if="row.kind === 'approval'"
        class="mb-3 min-w-0 rounded-xl border border-border p-3"
        data-testid="ai-tool-approval"
        :aria-label="t('aiAssistant.chatPage.tools.approvalTitle')"
      >
        <p class="break-words text-sm font-medium">
          {{ t(`aiAssistant.chatPage.tools.capabilities.${row.approval.toolName}`) }}
        </p>
        <p class="mt-1 text-xs text-muted-foreground" role="status">
          {{ t(`aiAssistant.chatPage.tools.${row.approval.status}`) }}
        </p>
        <p v-if="row.approval.status === 'pending'" class="mt-1 text-xs text-muted-foreground">
          {{ t('aiAssistant.chatPage.tools.impact') }}
        </p>
        <p
          v-if="row.approval.errorMessage"
          role="alert"
          class="mt-2 break-words text-xs text-destructive"
        >
          {{ row.approval.errorMessage }}
        </p>
        <div
          v-if="row.approval.status === 'pending' || row.approval.status === 'sending'"
          class="mt-3 flex flex-wrap gap-2"
        >
          <Button
            type="button"
            size="lg"
            class="px-3"
            :disabled="row.approval.status !== 'pending'"
            data-testid="ai-tool-approve"
            @click="$emit('tool-decision', row.approval, 'approve')"
          >
            {{ t('aiAssistant.chatPage.tools.approve') }}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            class="px-3"
            :disabled="row.approval.status !== 'pending'"
            data-testid="ai-tool-decline"
            @click="$emit('tool-decision', row.approval, 'decline')"
          >
            {{ t('aiAssistant.chatPage.tools.decline') }}
          </Button>
        </div>
      </section>

      <!-- Non-conversational divider -->
      <p
        v-else-if="row.kind === 'system-divider'"
        role="separator"
        data-testid="ai-system-divider"
        class="px-1 py-0.5 text-center text-xs text-muted-foreground"
      >
        {{ row.label }}
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  Loader2,
  Search,
  SquarePen,
  Wrench,
  X,
} from '@lucide/vue';
import {
  computeRunElapsedMs,
  deriveChatTimelineRows,
  deriveTimelineRowsFromTurn,
  formatDuration,
  formatWorkingTimer,
  subscribeVisibleSecondTick,
  type AgentActivityRecord,
  type AssistantTurnTimelineRow,
  type ChatTimelineRow,
  type ChatTurnFoldTimelineRow,
  type ChatTurnStatusTimelineRow,
  type ChatWorkRow,
  type ChatWorkingTimelineRow,
} from '../composables/agentActivity';
import type { ChatItem, ChatToolApproval } from '../composables/types';

const props = defineProps<{
  /** Ordered rows owned by this renderer (activity kinds are dispatched below). */
  rows?: ChatTimelineRow[];
  /** Legacy single-item source: rows are derived internally when `rows` is absent. */
  item?: ChatItem;
  /** Legacy turn source: rows are derived internally when `rows` is absent. */
  turn?: AssistantTurnTimelineRow;
}>();

const emit = defineEmits<{
  'toggle-turn': [turnKey: string, currentlyExpanded: boolean];
  'toggle-work-group': [groupId: string, currentlyExpanded: boolean];
  'tool-decision': [approval: ChatToolApproval, decision: 'approve' | 'decline'];
}>();

const { t, te, locale } = useI18n();

type ActivityRow = Exclude<
  ChatTimelineRow,
  { kind: 'user-message' | 'assistant-message' | 'assistant-meta' }
>;

function isActivityRow(row: ChatTimelineRow): row is ActivityRow {
  return (
    row.kind !== 'user-message' && row.kind !== 'assistant-message' && row.kind !== 'assistant-meta'
  );
}

const localExpandedTurns = ref(new Set<string>());
const localCollapsedTurns = ref(new Set<string>());
const localExpandedGroups = ref(new Set<string>());
const localCollapsedGroups = ref(new Set<string>());

const activityRows = computed<ActivityRow[]>(() => {
  const source: ChatTimelineRow[] = props.rows
    ? props.rows
    : props.turn
      ? deriveTimelineRowsFromTurn(props.turn, {
          expandedTurnKeys: localExpandedTurns.value,
          collapsedTurnKeys: localCollapsedTurns.value,
          expandedWorkGroupIds: localExpandedGroups.value,
          collapsedWorkGroupIds: localCollapsedGroups.value,
        })
      : deriveChatTimelineRows({
          timeline: [
            props.item ?? { id: 'empty', role: 'assistant', content: '', status: 'success' },
          ],
          expandedTurnKeys: localExpandedTurns.value,
          collapsedTurnKeys: localCollapsedTurns.value,
          expandedWorkGroupIds: localExpandedGroups.value,
          collapsedWorkGroupIds: localCollapsedGroups.value,
        });
  return source.filter(isActivityRow);
});

const nowMs = ref(Date.now());
let unsubscribeTick: (() => void) | undefined;

const needsLiveTick = computed(() => {
  const workingRow = activityRows.value.find(
    (row): row is ChatWorkingTimelineRow => row.kind === 'working',
  );
  if (!workingRow || workingRow.isWaiting) return false;
  return workingRow.startedAt !== null || workingRow.turn.activityUpdatedAt !== undefined;
});

watch(
  needsLiveTick,
  (active) => {
    unsubscribeTick?.();
    unsubscribeTick = undefined;
    if (active) {
      nowMs.value = Date.now();
      unsubscribeTick = subscribeVisibleSecondTick((tickNow) => {
        nowMs.value = tickNow;
      });
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  unsubscribeTick?.();
  unsubscribeTick = undefined;
});

function translateOrFallback(
  key: string,
  params: Record<string, unknown>,
  en: string,
  zh: string,
): string {
  if (te(key)) return t(key, params);
  return locale.value.toLowerCase().startsWith('zh') ? zh : en;
}

function toggleSetKey(
  expandedSet: Set<string>,
  collapsedSet: Set<string>,
  key: string,
  currentlyExpanded: boolean,
) {
  if (currentlyExpanded) {
    expandedSet.delete(key);
    collapsedSet.add(key);
  } else {
    collapsedSet.delete(key);
    expandedSet.add(key);
  }
}

function emitToggleTurn(turnKey: string, currentlyExpanded: boolean) {
  if (props.rows || props.turn) {
    emit('toggle-turn', turnKey, currentlyExpanded);
    return;
  }
  const nextExpanded = new Set(localExpandedTurns.value);
  const nextCollapsed = new Set(localCollapsedTurns.value);
  toggleSetKey(nextExpanded, nextCollapsed, turnKey, currentlyExpanded);
  localExpandedTurns.value = nextExpanded;
  localCollapsedTurns.value = nextCollapsed;
}

function emitToggleWorkGroup(groupId: string, currentlyExpanded: boolean) {
  if (props.rows || props.turn) {
    emit('toggle-work-group', groupId, currentlyExpanded);
    return;
  }
  const nextExpanded = new Set(localExpandedGroups.value);
  const nextCollapsed = new Set(localCollapsedGroups.value);
  toggleSetKey(nextExpanded, nextCollapsed, groupId, currentlyExpanded);
  localExpandedGroups.value = nextExpanded;
  localCollapsedGroups.value = nextCollapsed;
}

function silenceKey(row: ChatWorkingTimelineRow): string {
  const turn = row.turn;
  if (!turn.isActive || turn.activityUpdatedAt === undefined) return '';
  const elapsed = nowMs.value - turn.activityUpdatedAt;
  return elapsed >= 120_000 ? 'silentLong' : elapsed >= 30_000 ? 'silent' : '';
}

function workingLabel(row: ChatWorkingTimelineRow): string {
  if (row.phase === 'waiting') {
    return t('aiAssistant.activity.waiting');
  }
  const elapsedMs = computeRunElapsedMs(
    {
      runId: row.turn.runId ?? row.turnKey,
      startedAt: row.startedAt,
      completedAt: null,
      pausedDurationMs: row.pausedDurationMs,
      pausedAt: row.pausedAt,
      clockOffsetMs: row.clockOffsetMs,
    },
    nowMs.value,
  );
  if (elapsedMs !== null) {
    const duration = formatWorkingTimer(elapsedMs, locale.value);
    return translateOrFallback(
      'aiAssistant.activity.workingFor',
      { duration },
      `Working for ${duration}`,
      `已工作 ${duration}`,
    );
  }
  return t(`aiAssistant.activity.${row.phase}`);
}

function foldLabel(row: ChatTurnFoldTimelineRow): string {
  if (row.status === 'cancelled') {
    return translateOrFallback(
      'aiAssistant.activity.stopped',
      {},
      'You stopped this response',
      '你停止了本次回复',
    );
  }
  if (row.status === 'failed') {
    return t('aiAssistant.activity.error');
  }
  if (row.status === 'interrupted') {
    return t('aiAssistant.activity.interrupted');
  }
  return translateOrFallback('aiAssistant.activity.workedFor', {}, 'Worked for', '工作了');
}

/** The duration sits on the row's right; assistive tech gets the whole sentence. */
function foldAriaLabel(row: ChatTurnFoldTimelineRow): string {
  const label = foldLabel(row);
  if (row.elapsedMs === null) return label;
  return `${label} ${formatDuration(row.elapsedMs, locale.value)}`;
}

function turnStatusLabel(row: ChatTurnStatusTimelineRow): string {
  return t(
    row.status === 'cancelled'
      ? 'aiAssistant.activity.cancelled'
      : 'aiAssistant.activity.interrupted',
  );
}

function recoveryVisible(turn: AssistantTurnTimelineRow): boolean {
  return (
    !turn.isWaiting &&
    (turn.status === 'failed' || turn.status === 'interrupted' || turn.hasFailedTool)
  );
}

function workToggleSummary(row: Extract<ChatWorkRow, { kind: 'work-toggle' }>): string {
  const count = row.hiddenCount;
  const failedCount = row.groupedEntries.filter((entry) => entry.state === 'failed').length;
  const zh = locale.value.toLowerCase().startsWith('zh');
  const base = zh ? `共 ${count} 次工具调用` : `${count} tool calls`;
  if (failedCount > 0) {
    return zh ? `${base} · ${failedCount} 项失败` : `${base} · ${failedCount} failed`;
  }
  return base;
}

function toolLabel(call: AgentActivityRecord): string {
  const key = `aiAssistant.chatPage.tools.capabilities.${call.name}`;
  return call.builtin && te(key) ? t(key) : call.name || t('aiAssistant.activity.tool');
}

function stateLabel(state: string): string {
  const key = `aiAssistant.activity.${state}`;
  return te(key) ? t(key) : state;
}

defineExpose({ emitToggleTurn, emitToggleWorkGroup });
</script>
