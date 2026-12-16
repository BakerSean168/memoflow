/**
 * Boundary adapter: MemoFlow's canonical `ChatItem[]` → T3 Code's
 * `TimelineEntry[]` and `MessagesTimelineRowsInput`.
 *
 * This is the only place that reads `ChatItem`. Everything downstream consumes
 * the T3-parity projection in `./messages-timeline.logic.ts` exclusively; there
 * is no second projection algorithm.
 */
import type {
  AssistantRuntimeItemDetail,
  AssistantRuntimeItemView,
  AssistantToolDetail,
} from '@memoflow/ai-contracts';
import type { ChatItem, ChatToolApproval } from '../composables/types';
import type { ChatRunTiming } from '../composables/agentActivity';
import { deriveMessagesTimelineRows } from './messages-timeline.logic';
import type {
  MessageResolver,
  MessagesTimelineRow,
  MessagesTimelineRowsInput,
} from './messages-timeline.logic';
import type {
  ChatMessage,
  ProjectedTurnItem,
  TimelineEntry,
  TimelineLatestRun,
  ToolCallVisibility,
  ToolLifecycleStatus,
  WorkItemType,
  WorkLogEntry,
  WorkTone,
} from './types';

export interface ChatTimelineSource {
  readonly timeline: ReadonlyArray<ChatItem>;
  /** Run timings are MemoFlow's clock input, not part of the T3 model. */
  readonly getRunTiming?: (item: ChatItem) => ChatRunTiming | null;
}

export interface ChatTimelineBoundary {
  readonly entries: TimelineEntry[];
  /** Canonical item that produced a row, keyed by timeline entry id. */
  readonly itemByEntryId: ReadonlyMap<string, ChatItem>;
  /** Runs the user explicitly stopped, for T3's stopped-turn presentation. */
  readonly stoppedStatusByRunId: ReadonlyMap<string, 'cancelled' | 'interrupted'>;
  /** Runs whose displayed work failed, for the recovery notice. */
  readonly failedRunIds: ReadonlySet<string>;
  /** Elapsed time per settled run, carried for the status badge. */
  readonly elapsedByRunId: ReadonlyMap<string, number | null>;
  readonly isWorking: boolean;
  readonly waiting: boolean;
  readonly latestRun: TimelineLatestRun | null;
  readonly phase: LivePhase;
  readonly activeRunId: string | null;
  readonly activeTurnStartedAt: string | null;
  readonly activityUpdatedAt: number | undefined;
}

export type LivePhase = 'preparing' | 'processing' | 'waiting';

const EMPTY_TIME = '';

function toIso(value: number | undefined | null): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : EMPTY_TIME;
}

function itemRunId(item: ChatItem, timing: ChatRunTiming | null): string | null {
  return (
    timing?.runId ??
    item.localAgentSource?.runId ??
    item.approvals?.[0]?.runId ??
    item.askUserRequests?.[0]?.runId ??
    item.nativeRequests?.[0]?.runId ??
    item.businessOperation?.runId ??
    item.items?.[0]?.runId ??
    null
  );
}

function itemHasVisibleContent(item: ChatItem): boolean {
  return Boolean(
    item.role === 'user' ||
    item.memoryReceipt ||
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
    item.businessOperation,
  );
}

function pendingRequest(item: ChatItem, status: string): boolean {
  return status === 'pending' || status === 'sending';
}

export function isItemWaiting(item: ChatItem): boolean {
  return Boolean(
    item.approvals?.some((entry) => pendingRequest(item, entry.status)) ||
    item.askUserRequests?.some((entry) => pendingRequest(item, entry.status)) ||
    item.nativeRequests?.some((entry) => pendingRequest(item, entry.status)),
  );
}

function toolLifecycle(
  status: AssistantRuntimeItemView['status'] | ChatItem['status'],
  generating: boolean,
): ToolLifecycleStatus {
  if (status === 'running') return generating ? 'inProgress' : 'stopped';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled' || status === 'aborted' || status === 'interrupted') return 'stopped';
  return 'completed';
}

function legacyToolLifecycle(state: string, generating: boolean): ToolLifecycleStatus {
  if (state === 'running') return generating ? 'inProgress' : 'stopped';
  if (state === 'failed') return 'failed';
  if (state === 'denied') return 'declined';
  if (state === 'interrupted' || state === 'cancelled') return 'stopped';
  return 'completed';
}

/** Native item kinds with no dedicated T3 work item type. */
function nativeItemType(native: AssistantRuntimeItemView): WorkItemType {
  switch (native.kind) {
    case 'web_search':
      return 'web_search';
    case 'file_change':
      return 'file_change';
    case 'command':
      return 'command_execution';
    case 'mcp_tool':
      return 'mcp_tool_call';
    case 'tool':
      return 'dynamic_tool';
    case 'reasoning_summary':
      return 'reasoning';
    default:
      return 'dynamic_tool';
  }
}

function nativeToolName(native: AssistantRuntimeItemView): string {
  if (native.kind === 'tool' && native.detail?.kind === 'tool') return native.detail.name;
  return native.kind;
}

function nativeStructuredPayload(
  native: AssistantRuntimeItemView,
): WorkLogEntry['structuredPayload'] {
  const detail = native.detail;
  if (!detail) return null;
  return { type: native.kind, ...detail } as WorkLogEntry['structuredPayload'];
}

/**
 * Native item details expose `search`/`tool`/`file`; legacy tool activities
 * carry the product tool detail, `command`/`result`. Only the command variant
 * has a command line to show.
 */
function detailCommand(
  detail: AssistantRuntimeItemDetail | AssistantToolDetail | undefined,
): string | undefined {
  if (detail?.kind !== 'command') return undefined;
  const command = (detail as { command?: unknown }).command;
  return typeof command === 'string' ? command : undefined;
}

function workEntry(input: {
  id: string;
  item: ChatItem;
  runId: string | null;
  label: string;
  itemType?: WorkItemType;
  tone?: WorkTone;
  status?: ToolLifecycleStatus;
  detail?: string;
  command?: string;
  toolTitle?: string;
  structuredPayload?: WorkLogEntry['structuredPayload'];
  projectedItem?: ProjectedTurnItem;
}): WorkLogEntry {
  return {
    id: input.id,
    createdAt: toIso(input.item.createdAt),
    label: input.label,
    runId: input.runId,
    ...(input.itemType === undefined ? {} : { itemType: input.itemType }),
    ...(input.tone === undefined ? {} : { tone: input.tone }),
    ...(input.status === undefined ? {} : { toolLifecycleStatus: input.status }),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.command === undefined ? {} : { command: input.command }),
    ...(input.toolTitle === undefined ? {} : { toolTitle: input.toolTitle }),
    ...(input.structuredPayload ? { structuredPayload: input.structuredPayload } : {}),
    ...(input.projectedItem === undefined ? {} : { projectedItem: input.projectedItem }),
  };
}

function approvalEntry(
  item: ChatItem,
  approval: ChatToolApproval,
  runId: string | null,
  index: number,
): WorkLogEntry {
  const requestId = `${approval.runId}:${approval.toolCallId}`;
  return workEntry({
    id: `approval:${requestId}:${index}`,
    item,
    runId: approval.runId ?? runId,
    label: approval.toolName,
    itemType: 'dynamic_tool',
    tone: 'info',
    structuredPayload: { type: 'approval', approval } as WorkLogEntry['structuredPayload'],
    projectedItem: {
      sourceItemId: `approval:${requestId}`,
      item: {
        type: 'approval_request',
        requestId,
        runId: approval.runId ?? runId,
        status: approval.status,
      },
    },
  });
}

function reasoningEntry(
  item: ChatItem,
  runId: string | null,
  text: string,
  status: ToolLifecycleStatus,
  id = `reasoning:${item.id}`,
): WorkLogEntry {
  return workEntry({
    id,
    item,
    runId,
    label: 'Thought',
    itemType: 'reasoning',
    tone: 'thinking',
    status,
    detail: text,
  });
}

function messageEntry(input: {
  id: string;
  item: ChatItem;
  runId: string | null;
  role: 'user' | 'assistant';
  text: string;
  streaming: boolean;
  updatedAt?: string;
}): TimelineEntry {
  const createdAt = toIso(input.item.createdAt);
  const message: ChatMessage = {
    id: input.id,
    role: input.role,
    text: input.text,
    runId: input.runId,
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    streaming: input.streaming,
    ...(input.item.attachments?.length ? { attachments: input.item.attachments } : {}),
  };
  return { id: input.id, kind: 'message', createdAt, message };
}

function sortNativeItems(
  items: ReadonlyArray<AssistantRuntimeItemView>,
): AssistantRuntimeItemView[] {
  return [...items].sort(
    (left, right) => left.ordinal - right.ordinal || left.itemId.localeCompare(right.itemId),
  );
}

function buildItemEntries(
  item: ChatItem,
  runId: string | null,
  entries: TimelineEntry[],
  itemByEntryId: Map<string, ChatItem>,
  completedAtIso: string | undefined,
): void {
  const generating = item.status === 'generating';
  const pushWork = (entry: WorkLogEntry) => {
    entries.push({ id: entry.id, kind: 'work', createdAt: entry.createdAt, entry });
    itemByEntryId.set(entry.id, item);
  };
  const pushMessage = (input: Parameters<typeof messageEntry>[0]) => {
    const entry = messageEntry(input);
    entries.push(entry);
    itemByEntryId.set(entry.id, item);
  };

  for (const [index, approval] of (item.approvals ?? []).entries()) {
    pushWork(approvalEntry(item, approval, runId, index));
  }

  const nativeItems = item.items?.length ? sortNativeItems(item.items) : [];
  if (nativeItems.length) {
    const textItems = nativeItems.filter(
      (native) => native.kind === 'assistant_text' && native.content.trim(),
    );
    const terminalTextId = textItems[textItems.length - 1]?.itemId ?? null;
    const hasReasoning = nativeItems.some((native) => native.kind === 'reasoning_summary');
    if (item.reasoning?.trim() && !hasReasoning) {
      pushWork(reasoningEntry(item, runId, item.reasoning, toolLifecycle(item.status, generating)));
    }
    for (const native of nativeItems) {
      if (native.kind === 'assistant_text') {
        if (!native.content.trim()) continue;
        const isTerminal = native.itemId === terminalTextId;
        const entryId = `${item.id}#${native.itemId}`;
        pushMessage({
          id: entryId,
          item,
          runId,
          role: 'assistant',
          text: native.content,
          streaming: generating && isTerminal,
          updatedAt: completedAtIso ?? toIso(native.completedAt ?? item.createdAt ?? undefined),
        });
        continue;
      }
      if (native.kind === 'reasoning_summary') {
        pushWork(
          reasoningEntry(
            item,
            runId,
            native.content,
            toolLifecycle(native.status, generating),
            `item:${item.id}#${native.itemId}`,
          ),
        );
        continue;
      }
      pushWork(
        workEntry({
          id: `item:${item.id}#${native.itemId}`,
          item,
          runId,
          label: nativeToolName(native),
          itemType: nativeItemType(native),
          tone: 'tool',
          status: toolLifecycle(native.status, generating),
          command: detailCommand(native.detail),
          structuredPayload: nativeStructuredPayload(native),
        }),
      );
    }
    // A request-only turn still needs a row for its approval/input cards.
    const hasRequests =
      (item.askUserRequests?.length ?? 0) > 0 || (item.nativeRequests?.length ?? 0) > 0;
    if (hasRequests || (item.memoryReceipt && !terminalTextId)) {
      pushMessage({
        id: item.id,
        item,
        runId,
        role: 'assistant',
        text: '',
        streaming: generating,
      });
    }
    return;
  }

  if (item.reasoning?.trim()) {
    pushWork(reasoningEntry(item, runId, item.reasoning, toolLifecycle(item.status, generating)));
  }

  const legacyTools = [
    ...(item.toolActivities ?? (item.toolActivity ? [item.toolActivity] : [])).map((call) => ({
      id: `tool:${call.toolCallId}`,
      name: call.toolName,
      detail: call.detail,
      state: call.state,
    })),
    ...(
      item.nativeActivities ??
      (item.nativeActivity ? [{ ...item.nativeActivity, state: 'running' }] : [])
    ).map((call) => ({
      id: `native:${call.toolCallId}`,
      name: /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,79}$/u.test(call.label) ? call.label : '',
      detail: undefined,
      state: call.state,
    })),
  ].slice(-256);
  for (const call of legacyTools) {
    const structuredPayload = call.detail
      ? ({ type: call.detail.kind, ...call.detail } as WorkLogEntry['structuredPayload'])
      : null;
    pushWork(
      workEntry({
        id: call.id,
        item,
        runId,
        label: call.name,
        itemType: 'dynamic_tool',
        tone: 'tool',
        status: legacyToolLifecycle(String(call.state), generating),
        command: detailCommand(call.detail),
        structuredPayload,
      }),
    );
  }

  const hasTerminalStatus =
    item.status === 'error' || item.status === 'aborted' || item.status === 'interrupted';
  if (
    item.content.trim() ||
    item.memoryReceipt ||
    item.workflowInterruption ||
    item.askUserRequests?.length ||
    item.nativeRequests?.length ||
    hasTerminalStatus
  ) {
    pushMessage({
      id: item.id,
      item,
      runId,
      role: 'assistant',
      text: item.content,
      streaming: generating,
      updatedAt: completedAtIso ?? toIso(item.createdAt),
    });
  }
}

/** Latest run for the tail working row, derived from canonical item status. */
function latestRunOf(
  timeline: ReadonlyArray<ChatItem>,
  getRunTiming: (item: ChatItem) => ChatRunTiming | null,
  runIdByItem: ReadonlyMap<ChatItem, string>,
): TimelineLatestRun | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index]!;
    if (item.role !== 'assistant') continue;
    const timing = getRunTiming(item);
    const runId = runIdByItem.get(item);
    if (runId === undefined) continue;
    return {
      runId,
      status:
        item.status === 'generating'
          ? 'running'
          : item.status === 'error'
            ? 'failed'
            : item.status === 'aborted' || item.status === 'interrupted'
              ? 'interrupted'
              : 'completed',
      startedAt: timing?.startedAt != null ? toIso(timing.startedAt) : null,
      // A settled run must carry a completion boundary, otherwise the parity
      // projection treats the run as unsettled and keeps it unfolded.
      completedAt:
        item.status === 'generating'
          ? null
          : timing?.completedAt != null
            ? toIso(timing.completedAt)
            : toIso(item.createdAt),
      turnEnded: item.status !== 'generating',
    };
  }
  return null;
}

/**
 * Builds the T3 timeline entries plus the row-input metadata for one MemoFlow
 * conversation slice.
 */
export function buildChatTimelineBoundary(source: ChatTimelineSource): ChatTimelineBoundary {
  const resolveTiming = source.getRunTiming ?? (() => null);
  const timeline = source.timeline.filter((item) => itemHasVisibleContent(item));
  const entries: TimelineEntry[] = [];
  const itemByEntryId = new Map<string, ChatItem>();
  const stoppedStatusByRunId = new Map<string, 'cancelled' | 'interrupted'>();
  const failedRunIds = new Set<string>();
  const elapsedByRunId = new Map<string, number | null>();

  const runIdByItem = new Map<ChatItem, string>();
  for (const item of timeline) {
    const timing = resolveTiming(item);
    const resolved = itemRunId(item, timing) ?? `local:${item.id}`;
    runIdByItem.set(item, resolved);
    if (item.status === 'aborted') stoppedStatusByRunId.set(resolved, 'cancelled');
    if (item.status === 'interrupted') stoppedStatusByRunId.set(resolved, 'interrupted');
    if (item.status === 'error' || item.items?.some((native) => native.status === 'failed')) {
      failedRunIds.add(resolved);
    }
    if (item.toolActivities?.some((call) => call.state === 'failed')) failedRunIds.add(resolved);
    if (item.nativeActivities?.some((call) => call.state === 'failed')) failedRunIds.add(resolved);
    const elapsed =
      timing?.startedAt != null && timing.completedAt != null
        ? Math.max(0, timing.completedAt - timing.startedAt - (timing.pausedDurationMs ?? 0))
        : null;
    if (elapsed !== null) elapsedByRunId.set(resolved, elapsed);
  }

  for (const [index, item] of timeline.entries()) {
    const runId = runIdByItem.get(item)!;
    if (item.role === 'user') {
      // T3 ties a prompt to the response that answers it; MemoFlow items carry no
      // run id on the prompt, so the next assistant item supplies it.
      const nextAssistant = timeline
        .slice(index + 1)
        .find((candidate) => candidate.role === 'assistant');
      entries.push(
        messageEntry({
          id: item.id,
          item,
          runId: nextAssistant ? (runIdByItem.get(nextAssistant) ?? null) : null,
          role: 'user',
          text: item.content,
          streaming: false,
        }),
      );
      itemByEntryId.set(item.id, item);
      continue;
    }
    const timing = resolveTiming(item);
    buildItemEntries(
      item,
      runId,
      entries,
      itemByEntryId,
      timing?.completedAt != null ? toIso(timing.completedAt) : undefined,
    );
  }

  const lastItem = [...timeline].reverse().find((item) => item.role === 'assistant');
  const waiting = lastItem ? isItemWaiting(lastItem) : false;
  const generating = timeline.some((item) => item.status === 'generating');
  const isWorking = generating || waiting;
  const latestRun = latestRunOf(timeline, resolveTiming, runIdByItem);
  const activeRunId = latestRun?.runId ?? null;
  const activeItems = activeRunId
    ? timeline.filter((item) => runIdByItem.get(item) === activeRunId)
    : [];
  const phase: LivePhase = waiting
    ? 'waiting'
    : activeItems.some(
          (item) =>
            item.reasoning?.trim() ||
            item.items?.length ||
            item.toolActivities?.length ||
            item.toolActivity ||
            item.nativeActivities?.length ||
            item.content.trim() ||
            item.activityUpdatedAt !== undefined,
        )
      ? 'processing'
      : 'preparing';
  const activityUpdatedAt = activeItems.reduce<number | undefined>(
    (latest, item) =>
      item.activityUpdatedAt !== undefined &&
      (latest === undefined || item.activityUpdatedAt > latest)
        ? item.activityUpdatedAt
        : latest,
    undefined,
  );

  return {
    entries,
    itemByEntryId,
    stoppedStatusByRunId,
    failedRunIds,
    elapsedByRunId,
    isWorking,
    waiting,
    latestRun,
    phase,
    activeRunId,
    activeTurnStartedAt: latestRun?.startedAt ?? null,
    activityUpdatedAt,
  };
}

export interface ChatTimelineRowsOptions {
  readonly expandedRunIds?: ReadonlySet<string>;
  readonly expandedWorkGroupIds?: ReadonlySet<string>;
  readonly resolve?: MessageResolver;
  readonly toolCallVisibility?: ToolCallVisibility;
}

export interface ChatTimelineRowsResult {
  readonly rows: MessagesTimelineRow[];
  readonly boundary: ChatTimelineBoundary;
}

/** The single projection entry point used by both timeline consumers. */
export function deriveChatTimelineRowsFromItems(
  source: ChatTimelineSource,
  options: ChatTimelineRowsOptions = {},
): ChatTimelineRowsResult {
  const boundary = buildChatTimelineBoundary(source);
  const pendingApprovalRequestIds = new Set<string>();
  for (const entry of boundary.entries) {
    if (entry.kind !== 'work') continue;
    const item = entry.entry.projectedItem?.item;
    if (
      item?.type === 'approval_request' &&
      item.status !== 'approved' &&
      item.status !== 'declined'
    ) {
      const requestId = item['requestId'];
      if (typeof requestId === 'string') pendingApprovalRequestIds.add(requestId);
    }
  }
  const latestRun = boundary.latestRun
    ? {
        ...boundary.latestRun,
        status: boundary.isWorking
          ? 'running'
          : boundary.latestRun.status === 'running'
            ? 'completed'
            : boundary.latestRun.status,
        turnEnded: !boundary.isWorking,
      }
    : null;
  const input: MessagesTimelineRowsInput = {
    timelineEntries: boundary.entries,
    pendingApprovalRequestIds,
    latestRun,
    isWorking: boundary.isWorking,
    activeTurnStartedAt: boundary.activeTurnStartedAt,
    expandedRunIds: options.expandedRunIds,
    expandedWorkGroupIds: options.expandedWorkGroupIds,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...(options.toolCallVisibility === undefined
      ? {}
      : { toolCallVisibility: options.toolCallVisibility }),
  };
  const rows = deriveMessagesTimelineRows(input, options.resolve);
  return { rows, boundary };
}

/**
 * Locale resolver for the projection's own sentences. The projection supplies
 * T3's English templates; MemoFlow keeps its translated copy where a key
 * exists and falls back to the template otherwise.
 */
export function createParityResolver(input: {
  t: (key: string, params?: Record<string, unknown>) => string;
  te: (key: string) => boolean;
  isZh: boolean;
}): MessageResolver {
  const table: Record<string, { key: string; en: string; zh: string }> = {
    'Worked for {duration}': {
      key: 'aiAssistant.activity.workedForDuration',
      en: 'Worked for {duration}',
      zh: '工作了 {duration}',
    },
    Worked: { key: 'aiAssistant.activity.workedFor', en: 'Worked for', zh: '工作了' },
    'You stopped this response': {
      key: 'aiAssistant.activity.stopped',
      en: 'You stopped this response',
      zh: '你停止了本次回复',
    },
    'You stopped after {duration}': {
      key: 'aiAssistant.activity.stoppedDuration',
      en: 'You stopped this response · {duration}',
      zh: '你停止了本次回复 · {duration}',
    },
    'Context compaction': {
      key: 'aiAssistant.activity.contextCompaction',
      en: 'Context compaction',
      zh: '上下文压缩',
    },
    'Compacting context': {
      key: 'aiAssistant.activity.compactingContext',
      en: 'Compacting context',
      zh: '正在压缩上下文',
    },
    'Superseded attempt': {
      key: 'aiAssistant.activity.supersededAttempt',
      en: 'Superseded attempt',
      zh: '已被取代的尝试',
    },
  };
  return (template, params) => {
    const entry = table[template];
    let text = template;
    if (entry) {
      text = input.te(entry.key)
        ? input.t(entry.key, (params ?? {}) as Record<string, unknown>)
        : input.isZh
          ? entry.zh
          : entry.en;
    }
    if (!params) return text;
    return text.replace(/\{(\w+)\}/g, (match, key: string) =>
      Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
    );
  };
}
