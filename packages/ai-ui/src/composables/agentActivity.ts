/**
 * Agent activity and chat timeline projection.
 *
 * Pure timeline/turn projection, shared second-tick clock, and duration
 * formatting patterns are adapted from T3 Code (MIT License, Copyright (c) 2026
 * T3 Tools Inc., https://github.com/pingdotgg/t3code).
 */

import type {
  AssistantRuntimeEvent,
  AssistantRuntimeItemDetail,
  AssistantRuntimeItemView,
  AssistantToolDetail,
} from '@memoflow/ai-contracts';
import { ref, toRaw } from 'vue';
import type { ChatAskUserRequest, ChatItem, ChatNativeRequest, ChatToolApproval } from './types';

export interface ChatRunTiming {
  readonly runId: string;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly pausedDurationMs: number;
  readonly pausedAt?: number | null;
  readonly clockOffsetMs?: number;
  readonly terminalObserved?: boolean;
}

export interface AgentActivityRecord {
  readonly id: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly detail?: AssistantToolDetail | AssistantRuntimeItemDetail;
  readonly reasoning?: string;
  readonly truncated?: boolean;
  readonly createdAt?: number;
  readonly state: string;
  /** Structured native item type, when the provider exposed item identity. */
  readonly itemKind?: AssistantRuntimeItemView['kind'];
  readonly itemPhase?: AssistantRuntimeItemView['phase'];
  /** Provider turn order; only native item records carry it. */
  readonly ordinal?: number;
}

export type ToolGroupSummaryKind = 'read' | 'search' | 'edit' | 'mixed' | 'tool';

export interface ChatTurnFoldRow {
  readonly kind: 'turn-fold';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly status: 'completed' | 'cancelled' | 'failed' | 'interrupted';
  readonly elapsedMs: number | null;
  readonly expanded: boolean;
  /** Message rows the collapsed fold hides; the final reply is never listed. */
  readonly hiddenMessageIds: ReadonlySet<string>;
}

export type ChatWorkRow =
  | {
      readonly kind: 'working';
      readonly id: string;
      readonly turnKey: string;
      readonly startedAt: number | null;
      readonly pausedDurationMs: number;
      readonly pausedAt: number | null;
      readonly clockOffsetMs: number;
      readonly isWaiting: boolean;
      readonly phase: 'preparing' | 'processing' | 'waiting';
    }
  | {
      readonly kind: 'work-live';
      readonly id: string;
      readonly groupId: string;
      readonly entry: AgentActivityRecord;
      readonly groupedEntries: ReadonlyArray<AgentActivityRecord>;
      readonly expanded: boolean;
      readonly active: boolean;
    }
  | {
      readonly kind: 'work-toggle';
      readonly id: string;
      readonly groupId: string;
      readonly hiddenCount: number;
      readonly expanded: boolean;
      readonly hasFailure: boolean;
      readonly summaryKind: ToolGroupSummaryKind;
      readonly groupedEntries: ReadonlyArray<AgentActivityRecord>;
    }
  | {
      readonly kind: 'work';
      readonly id: string;
      readonly groupId: string;
      readonly groupedEntries: ReadonlyArray<AgentActivityRecord>;
      readonly isExpandedToolGroup: boolean;
    };

export interface AssistantTurnMessagePart {
  readonly id: string;
  readonly item: ChatItem;
}

export interface UserMessageTimelineRow {
  readonly kind: 'user-message';
  readonly id: string;
  readonly item: ChatItem;
  readonly groupedWithPrevious: boolean;
  readonly groupedWithNext: boolean;
}

/**
 * Live working indicator, ported from T3 Code's `working` row. It is the turn's
 * own timer slot; tool/thinking rows below it describe what the turn is doing.
 */
export type ChatWorkingTimelineRow = Extract<ChatWorkRow, { kind: 'working' }> & {
  readonly turn: AssistantTurnTimelineRow;
};

/**
 * One row per work state (live tool, collapsed group toggle, expanded details).
 * The owning turn is carried along as the adapter layer for timing/status copy.
 */
export type ChatWorkTimelineRow = ChatWorkRow & {
  readonly turn: AssistantTurnTimelineRow;
};

/** Indeterminate tail activity, ported from T3 Code's `thinking` row. */
export interface ChatThinkingTimelineRow {
  readonly kind: 'thinking';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly createdAt?: number;
  readonly turn: AssistantTurnTimelineRow;
}

export type ChatTurnFoldTimelineRow = ChatTurnFoldRow & {
  readonly turn: AssistantTurnTimelineRow;
};

/**
 * Settled turn that keeps every row visible: an explicit stop or a business
 * interruption gets a status badge instead of a fold, matching T3's interrupted
 * presentation.
 */
export interface ChatTurnStatusTimelineRow {
  readonly kind: 'turn-status';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly status: 'cancelled' | 'interrupted';
  readonly elapsedMs: number | null;
  readonly turn: AssistantTurnTimelineRow;
}

/** A pending/settled tool approval is its own addressable row. */
export interface ChatApprovalTimelineRow {
  readonly kind: 'approval';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string;
  readonly approval: ChatToolApproval;
  readonly turn: AssistantTurnTimelineRow;
}

/** One assistant text part. Content rendered here; requests ride on its item. */
export interface ChatAssistantMessageTimelineRow {
  readonly kind: 'assistant-message';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly item: ChatItem;
  readonly turn: AssistantTurnTimelineRow;
}

/** Trailing reply metadata (timestamp/copy), ported from T3's `assistant-meta`. */
export interface ChatAssistantMetaTimelineRow {
  readonly kind: 'assistant-meta';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly item: ChatItem;
  readonly createdAt?: number;
  readonly turn: AssistantTurnTimelineRow;
}

/** Non-conversational divider (system notices / run boundaries). */
export interface ChatSystemDividerTimelineRow {
  readonly kind: 'system-divider';
  readonly id: string;
  readonly turnKey: string | null;
  readonly runId: string | null;
  readonly label: string;
}

export interface AssistantTurnTimelineRow {
  readonly kind: 'assistant-turn';
  readonly id: string;
  readonly turnKey: string;
  readonly runId: string | null;
  readonly items: ReadonlyArray<ChatItem>;
  readonly primaryItem: ChatItem;
  readonly status: 'working' | 'waiting' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  readonly phase:
    | 'preparing'
    | 'processing'
    | 'waiting'
    | 'completed'
    | 'cancelled'
    | 'error'
    | 'interrupted';
  readonly isActive: boolean;
  readonly isWaiting: boolean;
  readonly timing: ChatRunTiming | null;
  readonly elapsedMs: number | null;
  readonly activityUpdatedAt?: number;
  readonly records: ReadonlyArray<AgentActivityRecord>;
  readonly runningRecords: ReadonlyArray<AgentActivityRecord>;
  readonly workRows: ReadonlyArray<ChatWorkRow>;
  readonly foldRow: ChatTurnFoldRow | null;
  readonly approvals: ReadonlyArray<ChatToolApproval>;
  readonly askUserRequests: ReadonlyArray<ChatAskUserRequest>;
  readonly nativeRequests: ReadonlyArray<ChatNativeRequest>;
  readonly localAgentSource?: ChatItem['localAgentSource'];
  readonly messages: ReadonlyArray<AssistantTurnMessagePart>;
  readonly hasFailedTool: boolean;
}

/**
 * Ordered timeline rows, aligned with T3 Code's `MessagesTimelineRow` stream:
 * each message, tool group, fold and indicator occupies its own addressable row
 * instead of one aggregated per-run block. Turn aggregation survives only as the
 * `turn` payload used for timing, status and disclosure semantics.
 */
export type ChatTimelineRow =
  | UserMessageTimelineRow
  | ChatWorkTimelineRow
  | ChatThinkingTimelineRow
  | ChatTurnFoldTimelineRow
  | ChatTurnStatusTimelineRow
  | ChatApprovalTimelineRow
  | ChatAssistantMessageTimelineRow
  | ChatAssistantMetaTimelineRow
  | ChatSystemDividerTimelineRow;

/**
 * Shared store-shaped clock ported from T3 Code `packages/client-runtime/src/clock.ts`.
 * A single timer serves all live rows and clears as soon as the last subscriber leaves.
 */
export interface ClockStore<A> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => A;
}

function makeTickStore<A>(read: () => A, periodMs: number): ClockStore<A> {
  let value = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const schedule = () => {
    timer = setTimeout(
      () => {
        timer = undefined;
        const next = read();
        if (next !== value) {
          value = next;
          for (const listener of listeners) listener();
        }
        if (listeners.size > 0 && timer === undefined) schedule();
      },
      periodMs - (Date.now() % periodMs),
    );
  };

  return {
    subscribe: (listener) => {
      if (listeners.size === 0) {
        value = read();
        schedule();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
    },
    getSnapshot: () => {
      if (timer === undefined) value = read();
      return value;
    },
  };
}

/** Epoch ms floored to the second, advancing on each wall-clock second. */
export const secondTick: ClockStore<number> = makeTickStore(
  () => Math.floor(Date.now() / 1000) * 1000,
  1000,
);

/** Subscribe to `secondTick` only while the document is visible; tears down immediately when hidden/unmounted. */
export function subscribeVisibleSecondTick(onTick: (nowMs: number) => void): () => void {
  let unsubscribeTick: (() => void) | undefined;
  let disposed = false;

  const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

  const syncSubscription = () => {
    if (disposed) return;
    if (isVisible()) {
      if (!unsubscribeTick) {
        unsubscribeTick = secondTick.subscribe(() => onTick(Date.now()));
        onTick(Date.now());
      }
    } else if (unsubscribeTick) {
      unsubscribeTick();
      unsubscribeTick = undefined;
    }
  };

  syncSubscription();
  const onVisibilityChange = () => syncSubscription();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    unsubscribeTick?.();
    unsubscribeTick = undefined;
  };
}

function isZhLocale(locale: string | undefined): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

/** Duration formatter ported from T3 Code `packages/shared/src/orchestrationTimingCopy.ts`. */
export function formatDuration(durationMs: number, locale = 'en-US'): string {
  const zh = isZhLocale(locale);
  if (!Number.isFinite(durationMs) || durationMs < 0) return zh ? '0 毫秒' : '0ms';
  if (durationMs < 1_000) {
    const ms = Math.max(1, Math.round(durationMs));
    return zh ? `${ms} 毫秒` : `${ms}ms`;
  }
  if (durationMs < 10_000) {
    const seconds = Math.round(durationMs / 100) / 10;
    return zh ? `${seconds} 秒` : `${seconds}s`;
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) {
    return zh ? `${totalSeconds} 秒` : `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours === 0) {
    return zh ? `${minutes} 分 ${seconds} 秒` : `${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return zh ? `${hours} 小时 ${minutes} 分 ${seconds} 秒` : `${hours}h ${minutes}m ${seconds}s`;
  }
  if (seconds > 0) {
    return zh ? `${hours} 小时 ${seconds} 秒` : `${hours}h ${seconds}s`;
  }
  return zh ? `${hours} 小时` : `${hours}h`;
}

/** Live working timer formatter ported from T3 Code `TimelineWorkGroupRows.logic.ts`. */
export function formatWorkingTimer(elapsedMs: number, locale = 'en-US'): string {
  const zh = isZhLocale(locale);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return zh ? '0 秒' : '0s';
  const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (elapsedSeconds < 60) {
    return zh ? `${elapsedSeconds} 秒` : `${elapsedSeconds}s`;
  }
  return formatDuration(elapsedSeconds * 1_000, locale);
}

const itemRunTimingMap = new WeakMap<ChatItem, ChatRunTiming>();
export const runTimingProjectionRevision = ref(0);

function runTimingsEqual(left: ChatRunTiming | undefined, right: ChatRunTiming): boolean {
  if (!left) return false;
  return (
    left.runId === right.runId &&
    left.startedAt === right.startedAt &&
    left.completedAt === right.completedAt &&
    left.pausedDurationMs === right.pausedDurationMs &&
    (left.pausedAt ?? null) === (right.pausedAt ?? null) &&
    (left.clockOffsetMs ?? 0) === (right.clockOffsetMs ?? 0) &&
    Boolean(left.terminalObserved) === Boolean(right.terminalObserved)
  );
}

export function setItemRunTiming(item: ChatItem, timing: ChatRunTiming): void {
  const raw = toRaw(item);
  const existing = itemRunTimingMap.get(raw);
  if (runTimingsEqual(existing, timing)) return;
  itemRunTimingMap.set(raw, timing);
  runTimingProjectionRevision.value += 1;
}

export function getItemRunTiming(item: ChatItem): ChatRunTiming | null {
  const raw = toRaw(item);
  const inline = (raw as ChatItem & { runTiming?: ChatRunTiming }).runTiming;
  return inline ?? itemRunTimingMap.get(raw) ?? null;
}

/**
 * Pure event-driven run timing reducer.
 *
 * Uses only runtime envelope timestamps (`event.createdAt`), never client
 * observation timestamps, for elapsed calculations. Handles duplicate started
 * events, waiting pauses, out-of-order arrivals, and missing terminal/start events.
 */
export function reduceRunTimingOnEvent(
  previous: ChatRunTiming | undefined,
  event: AssistantRuntimeEvent,
  hasPendingWait: boolean,
  clientNowMs = Date.now(),
): ChatRunTiming {
  const sameRun = previous?.runId === event.runId ? previous : undefined;
  const base: ChatRunTiming = sameRun ?? {
    runId: event.runId,
    startedAt: null,
    completedAt: null,
    pausedDurationMs: 0,
    pausedAt: null,
    clockOffsetMs: 0,
    terminalObserved: false,
  };

  if (event.type === 'assistant.run.started') {
    const earliestStart =
      base.startedAt === null ? event.createdAt : Math.min(base.startedAt, event.createdAt);
    const clockOffsetMs =
      base.startedAt === null
        ? event.createdAt > clientNowMs
          ? event.createdAt - clientNowMs
          : 0
        : (base.clockOffsetMs ?? 0);
    // Out-of-order late started after pause/completion keeps existing pause/terminal timestamps clamped.
    const pausedAt =
      base.pausedAt != null ? Math.max(earliestStart, base.pausedAt) : (base.pausedAt ?? null);
    const completedAt = base.completedAt != null ? Math.max(earliestStart, base.completedAt) : null;
    return {
      ...base,
      startedAt: earliestStart,
      pausedAt,
      completedAt,
      clockOffsetMs,
    };
  }

  // Once a terminal outcome is observed for this run, late non-terminal events cannot reopen or shift timing.
  if (base.terminalObserved) {
    return base;
  }

  if (
    event.type === 'assistant.approval.required' ||
    event.type === 'assistant.ask_user.required' ||
    event.type === 'assistant.request.required'
  ) {
    if (base.pausedAt != null) return base;
    const pausedAt =
      base.startedAt !== null ? Math.max(base.startedAt, event.createdAt) : event.createdAt;
    return {
      ...base,
      pausedAt,
    };
  }

  if (
    event.type === 'assistant.approval.resolved' ||
    event.type === 'assistant.ask_user.resolved' ||
    event.type === 'assistant.request.resolved'
  ) {
    if (hasPendingWait || base.pausedAt == null) return base;
    const addedPause = Math.max(0, event.createdAt - base.pausedAt);
    return {
      ...base,
      pausedDurationMs: base.pausedDurationMs + addedPause,
      pausedAt: null,
    };
  }

  if (
    event.type === 'assistant.run.completed' ||
    event.type === 'assistant.run.failed' ||
    event.type === 'assistant.run.cancelled'
  ) {
    const closingPause = base.pausedAt != null ? Math.max(0, event.createdAt - base.pausedAt) : 0;
    const completedAt =
      base.startedAt !== null ? Math.max(base.startedAt, event.createdAt) : event.createdAt;
    return {
      ...base,
      completedAt,
      pausedDurationMs: base.pausedDurationMs + closingPause,
      pausedAt: null,
      terminalObserved: true,
    };
  }

  return base;
}

/**
 * Compute active generation duration in milliseconds from a `ChatRunTiming`.
 * Returns `null` when reliable runtime start/terminal boundaries are absent.
 */
export function computeRunElapsedMs(
  timing: ChatRunTiming | null | undefined,
  liveNowMs?: number,
): number | null {
  if (!timing || timing.startedAt === null || !Number.isFinite(timing.startedAt)) {
    return null;
  }
  const pausedDuration = Number.isFinite(timing.pausedDurationMs)
    ? Math.max(0, timing.pausedDurationMs)
    : 0;
  if (
    timing.terminalObserved &&
    timing.completedAt !== null &&
    Number.isFinite(timing.completedAt)
  ) {
    return Math.max(0, timing.completedAt - timing.startedAt - pausedDuration);
  }
  if (liveNowMs !== undefined && Number.isFinite(liveNowMs)) {
    if (timing.pausedAt != null && Number.isFinite(timing.pausedAt)) {
      return Math.max(0, timing.pausedAt - timing.startedAt - pausedDuration);
    }
    return Math.max(0, liveNowMs + (timing.clockOffsetMs ?? 0) - timing.startedAt - pausedDuration);
  }
  return null;
}

export function isAgentWaiting(item: ChatItem): boolean {
  const pending = (value: { status: string }) =>
    value.status === 'pending' || value.status === 'sending';
  // Recovered ask_user/approval cards can be pending without an open stream.
  return Boolean(
    item.approvals?.some(pending) ||
    item.askUserRequests?.some(pending) ||
    item.nativeRequests?.some(pending),
  );
}

export function isAgentActive(item: ChatItem) {
  return item.status === 'generating' && !isAgentWaiting(item);
}

function sortNativeItems(
  items: ReadonlyArray<AssistantRuntimeItemView>,
): AssistantRuntimeItemView[] {
  return [...items].sort(
    (left, right) => left.ordinal - right.ordinal || left.itemId.localeCompare(right.itemId),
  );
}

function nativeItemState(
  native: AssistantRuntimeItemView,
  parentStatus: ChatItem['status'],
): string {
  if (native.status === 'running') return parentStatus === 'generating' ? 'running' : 'interrupted';
  if (native.status === 'failed') return 'failed';
  if (native.status === 'cancelled') return 'interrupted';
  return 'completed';
}

/** Sanitized, public label for a native item; never a provider argument or raw title. */
function nativeItemName(native: AssistantRuntimeItemView): string {
  if (native.kind === 'mcp_tool' || native.kind === 'tool')
    return native.detail?.kind === 'tool' ? native.detail.name : native.kind;
  return native.kind;
}

function projectNativeItemRecord(
  native: AssistantRuntimeItemView,
  parentStatus: ChatItem['status'],
): AgentActivityRecord {
  const base = {
    id: `item:${native.itemId}`,
    itemKind: native.kind,
    itemPhase: native.phase,
    ordinal: native.ordinal,
    state: nativeItemState(native, parentStatus),
    ...(native.startedAt !== undefined
      ? { createdAt: native.startedAt }
      : native.completedAt !== undefined
        ? { createdAt: native.completedAt }
        : {}),
  };
  if (native.kind === 'reasoning_summary')
    return {
      ...base,
      name: '',
      builtin: false,
      reasoning: native.content,
    };
  return {
    ...base,
    name: nativeItemName(native),
    builtin: false,
    ...(native.detail ? { detail: native.detail } : {}),
  };
}

function projectRawItemRecords(item: ChatItem): AgentActivityRecord[] {
  const reasoning: AgentActivityRecord[] = item.reasoning?.trim()
    ? [
        {
          id: `reasoning:${item.id}`,
          name: '',
          builtin: false,
          state:
            item.status === 'generating'
              ? 'running'
              : item.status === 'error'
                ? 'failed'
                : item.status === 'aborted' || item.status === 'interrupted'
                  ? 'interrupted'
                  : 'completed',
          reasoning: item.reasoning,
          truncated: item.reasoningTruncated,
          createdAt: item.createdAt,
        },
      ]
    : [];
  const legacyTools = [
    ...(item.toolActivities ?? (item.toolActivity ? [item.toolActivity] : [])).map((call) => ({
      id: `tool:${call.toolCallId}`,
      name: call.toolName,
      builtin: true,
      detail: call.detail,
      createdAt: item.createdAt,
      state: call.state as string,
    })),
    ...(
      item.nativeActivities ??
      (item.nativeActivity ? [{ ...item.nativeActivity, state: 'running' }] : [])
    ).map((call) => ({
      id: `native:${call.toolCallId}`,
      // Old ACP titles may contain commands/arguments. Only project tool identifiers.
      name: /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,79}$/u.test(call.label) ? call.label : '',
      builtin: false,
      createdAt: item.createdAt,
      state: call.state as string,
    })),
  ]
    .slice(-256)
    .map((call) => ({
      ...call,
      // A historical running snapshot is not evidence that a tool is still running.
      state: call.state === 'running' && item.status !== 'generating' ? 'interrupted' : call.state,
    }));

  const nativeItems = item.items?.length ? sortNativeItems(item.items) : [];
  const nativeWork = nativeItems.filter((native) => native.kind !== 'assistant_text');
  if (nativeWork.length) {
    // Item identity is authoritative: legacy tool/activity snapshots for the same
    // run would duplicate these entries and erase their provider order.
    const records = nativeWork.map((native) => projectNativeItemRecord(native, item.status));
    const hasNativeReasoning = nativeWork.some((native) => native.kind === 'reasoning_summary');
    const hasNativeTools = nativeWork.some((native) => native.kind !== 'reasoning_summary');
    // A provider can stream reasoning without item identity; keep it when the
    // item projection has no summary of its own.
    if (!hasNativeReasoning) records.unshift(...reasoning);
    if (!hasNativeTools) records.push(...legacyTools);
    return records;
  }
  return [...reasoning, ...legacyTools];
}

export function projectAgentActivity(item: ChatItem) {
  const waiting = isAgentWaiting(item);
  const active = item.status === 'generating' && !waiting;
  const records = projectRawItemRecords(item);
  const running = records.filter((call) => call.state === 'running');
  const phase = waiting
    ? 'waiting'
    : item.status === 'generating'
      ? running.length || item.activityUpdatedAt
        ? 'processing'
        : 'preparing'
      : item.status === 'success'
        ? 'completed'
        : item.status === 'aborted'
          ? 'cancelled'
          : item.status;
  return { active, phase, records, running };
}

function resolveItemRunId(item: ChatItem, timing: ChatRunTiming | null): string | null {
  return (
    timing?.runId ??
    item.localAgentSource?.runId ??
    item.approvals?.[0]?.runId ??
    item.askUserRequests?.[0]?.runId ??
    item.nativeRequests?.[0]?.runId ??
    item.businessOperation?.runId ??
    null
  );
}

function itemHasVisibleContent(item: ChatItem, timing: ChatRunTiming | null): boolean {
  return Boolean(
    item.role === 'user' ||
    item.content.trim() ||
    item.reasoning?.trim() ||
    item.status !== 'success' ||
    item.attachments?.length ||
    item.toolActivity ||
    item.toolActivities?.length ||
    item.approvals?.length ||
    item.nativeActivity ||
    item.nativeActivities?.length ||
    item.items?.length ||
    item.nativeRequests?.length ||
    item.askUserRequests?.length ||
    item.workflowInterruption ||
    item.businessOperation ||
    (timing && timing.startedAt !== null && timing.terminalObserved),
  );
}

function isReceiptOrActivityOnlyItem(item: ChatItem): boolean {
  return (
    item.role === 'assistant' &&
    !item.content.trim() &&
    !item.workflowInterruption &&
    !item.errorMessage &&
    Boolean(
      item.reasoning?.trim() ||
      item.approvals?.length ||
      item.askUserRequests?.length ||
      item.nativeRequests?.length ||
      item.toolActivities?.length ||
      item.toolActivity ||
      item.nativeActivities?.length ||
      item.nativeActivity ||
      item.items?.length ||
      item.businessOperation,
    )
  );
}

function classifyToolSummaryKind(
  records: ReadonlyArray<AgentActivityRecord>,
): ToolGroupSummaryKind {
  if (records.length === 0) return 'tool';
  let readCount = 0;
  let searchCount = 0;
  let editCount = 0;
  let otherCount = 0;
  for (const record of records) {
    if (record.itemKind) {
      // A structured native item declares its own type; never infer it from a name.
      if (record.itemKind === 'web_search') searchCount += 1;
      else if (record.itemKind === 'file_change') editCount += 1;
      else otherCount += 1;
      continue;
    }
    const name = record.name.toLowerCase();
    if (
      name.includes('search') ||
      name.includes('query') ||
      name.includes('grep') ||
      name.includes('find')
    ) {
      searchCount += 1;
    } else if (
      name.includes('overview') ||
      name.includes('summary') ||
      name.includes('upcoming') ||
      name.includes('read') ||
      name.includes('view')
    ) {
      readCount += 1;
    } else if (
      name.includes('create') ||
      name.includes('set') ||
      name.includes('clear') ||
      name.includes('edit') ||
      name.includes('write') ||
      name.includes('start') ||
      name.includes('pause') ||
      name.includes('resume') ||
      name.includes('end') ||
      name.includes('execute')
    ) {
      editCount += 1;
    } else {
      otherCount += 1;
    }
  }
  const activeKinds = [readCount > 0, searchCount > 0, editCount > 0, otherCount > 0].filter(
    Boolean,
  ).length;
  if (activeKinds > 1) return 'mixed';
  if (searchCount > 0) return 'search';
  if (readCount > 0) return 'read';
  if (editCount > 0) return 'edit';
  return 'tool';
}

function aggregateTurnRecords(
  items: ReadonlyArray<ChatItem>,
  turnGenerating: boolean,
): AgentActivityRecord[] {
  const byId = new Map<string, AgentActivityRecord>();
  for (const item of items) {
    for (const record of projectRawItemRecords(item)) {
      const normalized: AgentActivityRecord =
        record.state === 'running' && !turnGenerating
          ? { ...record, state: 'interrupted' }
          : record;
      if (byId.has(normalized.id)) {
        byId.delete(normalized.id);
      }
      byId.set(normalized.id, normalized);
    }
  }
  const records = [...byId.values()];
  if (records.some((record) => record.ordinal !== undefined))
    return records.sort(
      (left, right) =>
        (left.ordinal ?? 0) - (right.ordinal ?? 0) || left.id.localeCompare(right.id),
    );
  return [
    ...records.filter((record) => record.reasoning),
    ...records.filter((record) => !record.reasoning).slice(-256),
  ];
}

function pickTurnTiming(
  items: ReadonlyArray<ChatItem>,
  getRunTiming: (item: ChatItem) => ChatRunTiming | null,
): ChatRunTiming | null {
  let candidate: ChatRunTiming | null = null;
  for (const item of items) {
    const timing = getRunTiming(item);
    if (!timing) continue;
    if (
      !candidate ||
      (timing.startedAt !== null && candidate.startedAt === null) ||
      (timing.terminalObserved && !candidate.terminalObserved)
    ) {
      candidate = timing;
    }
  }
  return candidate;
}

export interface ChatTimelineDisclosureInput {
  readonly expandedTurnKeys?: ReadonlySet<string>;
  readonly collapsedTurnKeys?: ReadonlySet<string>;
  readonly expandedWorkGroupIds?: ReadonlySet<string>;
  readonly collapsedWorkGroupIds?: ReadonlySet<string>;
}

export interface DeriveChatTimelineRowsInput extends ChatTimelineDisclosureInput {
  readonly timeline: ReadonlyArray<ChatItem>;
  readonly getRunTiming?: (item: ChatItem) => ChatRunTiming | null;
}

function projectItemRecords(item: ChatItem): AgentActivityRecord[] {
  return projectRawItemRecords(item);
}

/** T3's terminal assistant message: the turn's last reply, which a fold never hides. */
function lastReplyItemId(items: ReadonlyArray<ChatItem>): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.content.trim()) return item.id;
  }
  return null;
}

function itemHasTimelineMessage(item: ChatItem): boolean {
  return Boolean(
    item.content.trim() ||
    item.workflowInterruption ||
    item.status === 'aborted' ||
    item.status === 'error' ||
    item.askUserRequests?.length ||
    item.nativeRequests?.length,
  );
}

function settledWorkRowsForItem(
  item: ChatItem,
  turn: AssistantTurnTimelineRow,
  input: ChatTimelineDisclosureInput,
  records = projectItemRecords(item),
): ChatWorkRow[] {
  if (records.length > 1 && records.some((record) => record.reasoning)) {
    return [
      ...records
        .filter((record) => record.reasoning)
        .flatMap((record) => settledWorkRowsForItem(item, turn, input, [record])),
      ...settledWorkRowsForItem(
        item,
        turn,
        input,
        records.filter((record) => !record.reasoning),
      ),
    ];
  }
  if (records.length === 0) return [];
  const groupId = `work-group:${turn.turnKey}:${item.id}${records[0]?.reasoning ? ':reasoning' : ''}`;
  if (records.length === 1) {
    return [
      {
        kind: 'work',
        id: `work:${groupId}`,
        groupId,
        groupedEntries: records,
        isExpandedToolGroup: false,
      },
    ];
  }
  const hasFailure = records.some((record) => record.state === 'failed');
  const expanded =
    (turn.foldRow?.expanded && !input.collapsedWorkGroupIds?.has(groupId)) ||
    (hasFailure && !input.collapsedWorkGroupIds?.has(groupId)) ||
    (input.expandedWorkGroupIds?.has(groupId) ?? false);
  const rows: ChatWorkRow[] = [
    {
      kind: 'work-toggle',
      id: `work-toggle:${groupId}`,
      groupId,
      hiddenCount: records.length,
      expanded,
      hasFailure,
      summaryKind: classifyToolSummaryKind(records),
      groupedEntries: records,
    },
  ];
  if (expanded) {
    rows.push({
      kind: 'work',
      id: `work:${groupId}`,
      groupId,
      groupedEntries: records,
      isExpandedToolGroup: true,
    });
  }
  return rows;
}

/** T3's tail `thinking` row: live turn with nothing to show yet and no streamed text. */
function shouldShowThinkingRow(turn: AssistantTurnTimelineRow): boolean {
  return (
    turn.status === 'working' &&
    !turn.isWaiting &&
    turn.records.length === 0 &&
    !turn.records.some((record) => record.reasoning) &&
    !turn.workRows.some((row) => row.kind === 'work-live') &&
    turn.messages.every((part) => part.item.content.trim().length === 0)
  );
}

/**
 * A text part of a native item run. It keeps the parent's status/run identity but
 * carries only its own public text, so one provider item never re-renders another.
 */
function nativeTextPartItem(
  item: ChatItem,
  native: AssistantRuntimeItemView,
  isTerminal: boolean,
): ChatItem {
  return {
    ...item,
    id: `${item.id}#${native.itemId}`,
    content: native.content,
    reasoning: undefined,
    reasoningTruncated: undefined,
    attachments: undefined,
    approvals: undefined,
    askUserRequests: isTerminal ? item.askUserRequests : undefined,
    nativeRequests: isTerminal ? item.nativeRequests : undefined,
    toolActivity: undefined,
    toolActivities: undefined,
    nativeActivity: undefined,
    nativeActivities: undefined,
    items: undefined,
    createdAt: isTerminal ? item.createdAt : undefined,
  };
}

function nativeWorkRow(native: AssistantRuntimeItemView, item: ChatItem): ChatWorkRow {
  const groupId = `work-item:${native.itemId}`;
  return {
    kind: 'work',
    id: `work:${groupId}`,
    groupId,
    groupedEntries: [projectNativeItemRecord(native, item.status)],
    isExpandedToolGroup: false,
  };
}

/**
 * Flatten one aggregated turn into T3's ordered row stream. Run aggregation is
 * not rendered: it only supplies timing, status and disclosure decisions.
 */
export function deriveTimelineRowsFromTurn(
  turn: AssistantTurnTimelineRow,
  input: ChatTimelineDisclosureInput = {},
): ChatTimelineRow[] {
  const rows: ChatTimelineRow[] = [];
  const active = turn.status === 'working' || turn.status === 'waiting';
  const hideFoldedRows = !active && turn.foldRow !== null && !turn.foldRow.expanded;
  const hiddenMessageIds = hideFoldedRows ? turn.foldRow!.hiddenMessageIds : null;
  const seenApprovals = new Set<string>();

  if (active) {
    const workingRow = turn.workRows.find((row) => row.kind === 'working');
    if (workingRow) rows.push({ ...workingRow, turn });
  } else if (turn.foldRow) {
    rows.push({ ...turn.foldRow, turn });
  } else if (turn.status === 'cancelled' || turn.status === 'interrupted') {
    // T3 keeps an explicitly stopped or interrupted turn unfolded and marks the
    // item instead of folding its work away.
    rows.push({
      kind: 'turn-status',
      id: `turn-status:${turn.turnKey}`,
      turnKey: turn.turnKey,
      runId: turn.runId,
      status: turn.status,
      elapsedMs: turn.elapsedMs,
      turn,
    });
  }

  for (const item of turn.items) {
    const natives = item.workflowInterruption
      ? // Business interruption copy is one visible body (U9), never item-sliced.
        []
      : item.items?.length
        ? sortNativeItems(item.items)
        : [];
    if (!natives.length && !active && !hideFoldedRows) {
      for (const workRow of settledWorkRowsForItem(item, turn, input)) {
        rows.push({ ...workRow, turn });
      }
    }
    for (const approval of item.approvals ?? []) {
      const key = `${approval.runId}:${approval.toolCallId}`;
      if (seenApprovals.has(key)) continue;
      seenApprovals.add(key);
      rows.push({
        kind: 'approval',
        id: `approval:${key}`,
        turnKey: turn.turnKey,
        runId: approval.runId,
        approval,
        turn,
      });
    }
    if (natives.length) {
      const textNatives = natives.filter(
        (native) => native.kind === 'assistant_text' && native.content.trim(),
      );
      const terminalTextId = textNatives[textNatives.length - 1]?.itemId ?? null;
      for (const native of natives) {
        if (native.kind === 'assistant_text') {
          if (!native.content.trim()) continue;
          const isTerminal = native.itemId === terminalTextId;
          // A folded turn keeps only its terminal reply, exactly like the
          // aggregated message projection.
          if (!active && hideFoldedRows && !isTerminal) continue;
          const partItem = nativeTextPartItem(item, native, isTerminal);
          rows.push({
            kind: 'assistant-message',
            id: `assistant-message:${partItem.id}`,
            turnKey: turn.turnKey,
            runId: turn.runId,
            item: partItem,
            turn,
          });
          continue;
        }
        if (active || !hideFoldedRows) {
          rows.push({ ...nativeWorkRow(native, item), turn });
        }
      }
      if (!textNatives.length && itemHasTimelineMessage(item)) {
        rows.push({
          kind: 'assistant-message',
          id: `assistant-message:${item.id}`,
          turnKey: turn.turnKey,
          runId: turn.runId,
          item,
          turn,
        });
      }
      continue;
    }
    if (hiddenMessageIds?.has(item.id)) continue;
    if (itemHasTimelineMessage(item)) {
      rows.push({
        kind: 'assistant-message',
        id: `assistant-message:${item.id}`,
        turnKey: turn.turnKey,
        runId: turn.runId,
        item,
        turn,
      });
    }
  }

  if (active) {
    for (const workRow of turn.workRows) {
      if (workRow.kind === 'working') continue;
      rows.push({ ...workRow, turn });
    }
    if (shouldShowThinkingRow(turn)) {
      rows.push({
        kind: 'thinking',
        id: `thinking:${turn.turnKey}`,
        turnKey: turn.turnKey,
        runId: turn.runId,
        ...(turn.timing?.startedAt != null ? { createdAt: turn.timing.startedAt } : {}),
        turn,
      });
    }
  }

  return rows;
}

function buildAssistantTurn(
  items: ChatItem[],
  runId: string | null,
  input: DeriveChatTimelineRowsInput,
  resolveTiming: (item: ChatItem) => ChatRunTiming | null,
): AssistantTurnTimelineRow {
  const primaryItem = items[items.length - 1]!;
  const turnKey = runId ? `run:${runId}` : `item:${primaryItem.id}`;
  const timing = pickTurnTiming(items, resolveTiming);
  const isWaiting = items.some(isAgentWaiting);
  const turnGenerating = items.some((item) => item.status === 'generating');
  const isActive = turnGenerating && !isWaiting;

  const status: AssistantTurnTimelineRow['status'] = isWaiting
    ? 'waiting'
    : turnGenerating
      ? 'working'
      : items.some((item) => item.status === 'error')
        ? 'failed'
        : items.some((item) => item.status === 'aborted')
          ? 'cancelled'
          : items.some((item) => item.status === 'interrupted')
            ? 'interrupted'
            : 'completed';

  const records = aggregateTurnRecords(items, turnGenerating);
  const runningRecords = records.filter((record) => record.state === 'running');
  const activityUpdatedAt = items.reduce<number | undefined>(
    (latest, item) =>
      item.activityUpdatedAt !== undefined &&
      (latest === undefined || item.activityUpdatedAt > latest)
        ? item.activityUpdatedAt
        : latest,
    undefined,
  );

  const phase: AssistantTurnTimelineRow['phase'] = isWaiting
    ? 'waiting'
    : turnGenerating
      ? runningRecords.length > 0 || activityUpdatedAt !== undefined || timing?.startedAt != null
        ? 'processing'
        : 'preparing'
      : status === 'completed'
        ? 'completed'
        : status === 'cancelled'
          ? 'cancelled'
          : status === 'failed'
            ? 'error'
            : 'interrupted';

  const hasFailedTool = records.some((record) => record.state === 'failed');
  const hasNativeItems = items.some((item) => item.items?.length);
  const workRows: ChatWorkRow[] = [];
  let foldRow: ChatTurnFoldRow | null = null;

  if (status === 'working' || status === 'waiting') {
    workRows.push({
      kind: 'working',
      id: `working:${turnKey}`,
      turnKey,
      startedAt: timing?.startedAt ?? null,
      pausedDurationMs: timing?.pausedDurationMs ?? 0,
      pausedAt: timing?.pausedAt ?? null,
      clockOffsetMs: timing?.clockOffsetMs ?? 0,
      isWaiting,
      phase: phase === 'waiting' ? 'waiting' : phase === 'preparing' ? 'preparing' : 'processing',
    });
    // Item-native runs render each work entry at its provider ordinal instead of
    // one aggregate latest-tool row.
    if (!hasNativeItems && records.length > 0) {
      const groupId = `work-group:${turnKey}`;
      const expanded =
        (hasFailedTool && !input.collapsedWorkGroupIds?.has(groupId)) ||
        (input.expandedWorkGroupIds?.has(groupId) ?? false);
      const latestEntry = runningRecords[runningRecords.length - 1] ?? records[records.length - 1]!;
      workRows.push({
        kind: 'work-live',
        id: `work-live:${turnKey}`,
        groupId,
        entry: latestEntry,
        groupedEntries: records,
        expanded,
        active: isActive && latestEntry.state === 'running',
      });
      if (expanded) {
        workRows.push({
          kind: 'work',
          id: `work:${groupId}`,
          groupId,
          groupedEntries: records,
          isExpandedToolGroup: true,
        });
      }
    }
  } else {
    const elapsedMs = computeRunElapsedMs(timing);
    // T3 folds a settled turn's intermediate work behind "Worked for", keeping
    // the final reply and the cards a fold never hides. Three settled turns stay
    // unfolded: an explicit stop, a business interruption, and a turn whose only
    // content is the reply itself (nothing to fold).
    const businessInterruption = items.some(
      (item) => item.workflowInterruption !== undefined || item.status === 'interrupted',
    );
    const terminalItemId = businessInterruption ? null : lastReplyItemId(items);
    const hiddenMessageIds = new Set<string>();
    for (const item of items) {
      if (item.id === terminalItemId || !item.content.trim()) continue;
      if (item.workflowInterruption !== undefined || item.status === 'interrupted') continue;
      hiddenMessageIds.add(item.id);
    }
    const userStopped = status === 'cancelled';
    const showFold =
      !businessInterruption && !userStopped && (records.length > 0 || hiddenMessageIds.size > 0);
    const unfoldByFailure = status === 'failed' || hasFailedTool;
    const turnExpanded =
      (unfoldByFailure && !input.collapsedTurnKeys?.has(turnKey)) ||
      (input.expandedTurnKeys?.has(turnKey) ?? false);
    if (showFold) {
      foldRow = {
        kind: 'turn-fold',
        id: `turn-fold:${turnKey}`,
        turnKey,
        runId,
        status,
        elapsedMs,
        expanded: turnExpanded,
        hiddenMessageIds,
      };
    }
  }

  const approvals: ChatToolApproval[] = [];
  const seenApprovals = new Set<string>();
  const askUserRequests: ChatAskUserRequest[] = [];
  const seenAskUser = new Set<string>();
  const nativeRequests: ChatNativeRequest[] = [];
  const seenNative = new Set<string>();
  const messages: AssistantTurnMessagePart[] = [];
  let localAgentSource: ChatItem['localAgentSource'];

  for (const item of items) {
    if (item.localAgentSource) localAgentSource = item.localAgentSource;
    for (const approval of item.approvals ?? []) {
      const key = `${approval.runId}:${approval.toolCallId}`;
      if (!seenApprovals.has(key)) {
        seenApprovals.add(key);
        approvals.push(approval);
      }
    }
    for (const request of item.askUserRequests ?? []) {
      const key = `${request.runId}:${request.toolCallId}`;
      if (!seenAskUser.has(key)) {
        seenAskUser.add(key);
        askUserRequests.push(request);
      }
    }
    for (const request of item.nativeRequests ?? []) {
      const key = request.request.requestId;
      if (!seenNative.has(key)) {
        seenNative.add(key);
        nativeRequests.push(request);
      }
    }
    if (
      item.content.trim() ||
      item.workflowInterruption ||
      item.status === 'aborted' ||
      item.status === 'error'
    ) {
      messages.push({ id: item.id, item });
    }
  }

  return {
    kind: 'assistant-turn',
    id: `turn:${turnKey}`,
    turnKey,
    runId,
    items,
    primaryItem,
    status,
    phase,
    isActive,
    isWaiting,
    timing,
    elapsedMs: computeRunElapsedMs(timing),
    ...(activityUpdatedAt !== undefined ? { activityUpdatedAt } : {}),
    records,
    runningRecords,
    workRows,
    foldRow,
    approvals,
    askUserRequests,
    nativeRequests,
    ...(localAgentSource ? { localAgentSource } : {}),
    messages,
    hasFailedTool,
  };
}

/**
 * Derive T3-aligned ordered timeline rows from MemoFlow's `ChatItem[]`.
 *
 * User messages stay one row each; every assistant run is flattened into
 * addressable `assistant-message`, `work`, `work-live`, `work-toggle`,
 * `working`, `thinking`, `turn-fold` and `approval` rows in conversation order.
 * Run aggregation remains only inside each row's `turn` payload for timing,
 * status and disclosure semantics.
 */
export function deriveChatTimelineRows(input: DeriveChatTimelineRowsInput): ChatTimelineRow[] {
  const resolveTiming = input.getRunTiming ?? getItemRunTiming;
  const visibleItems = input.timeline.filter((item) =>
    itemHasVisibleContent(item, resolveTiming(item)),
  );

  // Group consecutive assistant items that share the same runId or belong to the same receipt+reply turn.
  const segments: Array<
    | { kind: 'user'; item: ChatItem }
    | { kind: 'assistant'; items: ChatItem[]; runId: string | null }
  > = [];

  for (const item of visibleItems) {
    if (item.role === 'user') {
      segments.push({ kind: 'user', item });
      continue;
    }
    const itemRunId = resolveItemRunId(item, resolveTiming(item));
    const previous = segments[segments.length - 1];
    if (previous?.kind === 'assistant') {
      const sameRun = itemRunId !== null && previous.runId === itemRunId;
      const canMergeUnkeyedReceipt =
        (itemRunId === null || previous.runId === null) &&
        (previous.items.every(isReceiptOrActivityOnlyItem) || isReceiptOrActivityOnlyItem(item));
      if (sameRun || canMergeUnkeyedReceipt) {
        previous.items.push(item);
        if (previous.runId === null && itemRunId !== null) {
          previous.runId = itemRunId;
        }
        continue;
      }
    }
    segments.push({ kind: 'assistant', items: [item], runId: itemRunId });
  }

  const rows: ChatTimelineRow[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.kind === 'user') {
      const prev = segments[index - 1];
      const next = segments[index + 1];
      rows.push({
        kind: 'user-message',
        id: segment.item.id,
        item: segment.item,
        groupedWithPrevious: prev?.kind === 'user',
        groupedWithNext: next?.kind === 'user',
      });
      continue;
    }

    const turn = buildAssistantTurn(segment.items, segment.runId, input, resolveTiming);
    rows.push(...deriveTimelineRowsFromTurn(turn, input));
  }

  return rows;
}
