/**
 * Row assembly helpers: entry visibility, superseded reasoning settling, and
 * the post-passes that add assistant meta, thread summaries and message
 * grouping.
 */

import type {
  ProjectedTurnItem,
  RunId,
  RuntimeRequestId,
  TimelineEntry,
  ToolCallVisibility,
} from './types';
import { defaultResolver } from './messages-timeline-messages';
import {
  isLiveSubagentTurnItem,
  lastResponseBoundaryIndex,
  liveThoughtLine,
  resolveUserMessagePresentation,
  timelineEntryIsCompaction,
  timelineEntryIsSteer,
  timelineEntryStartsResponse,
  workEntryDisplayIndicatesToolFailure,
  workEntryHiddenByToolCallVisibility,
  workLogEntryIsToolLike,
} from './messages-timeline-entry-predicates';
import {
  deriveActiveVisualResponseRunIds,
  deriveTerminalAssistantMessageIds,
  deriveTurnFolds,
  deriveUnsettledRunId,
  failedTimelineRunIds,
  liveSubagentCardEntryIds,
  retainedAssistantReplyEntryIds,
} from './messages-timeline-turn-folds';
import type {
  MessagesTimelineRow,
  MessagesTimelineRowsInput,
  TurnFold,
} from './messages-timeline-types';

export function attachTrailingToolGroupsToAssistant(
  rows: ReadonlyArray<MessagesTimelineRow>,
): MessagesTimelineRow[] {
  const messageRowsWithoutMeta = new Set<string>();
  const metaRowsAfterIndex = new Map<
    number,
    Extract<MessagesTimelineRow, { kind: 'assistant-meta' }>
  >();

  for (const [messageIndex, row] of rows.entries()) {
    const runId = row.kind === 'message' ? (row.message.runId ?? null) : null;
    if (
      row.kind !== 'message' ||
      row.message.role !== 'assistant' ||
      !row.showAssistantMeta ||
      runId === null
    ) {
      continue;
    }

    let lastTrailingWorkIndex = -1;
    let hasTrailingToolGroup = false;
    for (let index = messageIndex + 1; index < rows.length; index += 1) {
      const candidate = rows[index];
      if (!candidate || candidate.kind === 'message') {
        break;
      }
      if (candidate.kind === 'work-toggle' && candidate.runId === runId) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === 'event' &&
        candidate.resourceSummary &&
        candidate.projectedItem.item.runId === runId
      ) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === 'work' &&
        candidate.groupedEntries.some((entry) => entry.runId === runId)
      ) {
        if (
          !candidate.isExpandedToolGroup &&
          candidate.groupedEntries.some(
            (entry) =>
              workLogEntryIsToolLike(entry) ||
              (entry.projectedItem?.item.type === 'error' &&
                entry.projectedItem.item.status === 'failed'),
          )
        ) {
          hasTrailingToolGroup = true;
        }
        if (hasTrailingToolGroup) {
          lastTrailingWorkIndex = index;
        }
      }
    }

    if (lastTrailingWorkIndex < 0) {
      continue;
    }

    messageRowsWithoutMeta.add(row.id);
    metaRowsAfterIndex.set(lastTrailingWorkIndex, {
      kind: 'assistant-meta',
      id: `assistant-meta:${row.message.id}`,
      ...(row.projectedItem === undefined ? {} : { projectedItem: row.projectedItem }),
      createdAt: rows[lastTrailingWorkIndex]?.createdAt ?? row.message.updatedAt,
      message: row.message,
      showAssistantCopyButton: row.showAssistantCopyButton,
      assistantCopyStreaming: row.assistantCopyStreaming,
    });
  }

  const result: MessagesTimelineRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'message' && messageRowsWithoutMeta.has(row.id)) {
      result.push({ ...row, showAssistantMeta: false, showAssistantCopyButton: false });
    } else {
      result.push(row);
    }
    const metaRow = metaRowsAfterIndex.get(index);
    if (metaRow) {
      result.push(metaRow);
    }
  }
  return result;
}

// Hide delegation rows only when task ids identify durable child cards; prompts can repeat.
function withoutSubagentDelegationRows(entries: ReadonlyArray<TimelineEntry>) {
  const childrenByRun = new Map<RunId, Set<string>>();
  for (const entry of entries) {
    if (entry.kind !== 'event' || entry.projectedItem.item.type !== 'subagent') continue;
    const item = entry.projectedItem.item;
    if (item.origin !== 'app_owned' || item.runId === null || item.runId === undefined) continue;
    const children = childrenByRun.get(item.runId) ?? new Set<string>();
    if (item.subagentId !== undefined) children.add(item.subagentId);
    childrenByRun.set(item.runId, children);
  }
  return entries.filter((entry) => {
    if (entry.kind !== 'work' || workEntryDisplayIndicatesToolFailure(entry.entry)) return true;
    const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
    if (
      item?.type !== 'dynamic_tool' ||
      item.runId === null ||
      item.runId === undefined ||
      (item.status !== 'running' && item.status !== 'completed')
    )
      return true;
    // Delegation definition lookup is a provider adapter concern; without it the
    // row stays visible rather than being hidden by guesswork.
    return true;
  });
}

const supersededReasoningEntries = new WeakMap<TimelineEntry, TimelineEntry>();

function settleSupersededReasoning(entries: ReadonlyArray<TimelineEntry>) {
  return entries.map((entry, index) => {
    if (
      index === entries.length - 1 ||
      entry.kind !== 'work' ||
      entry.entry.itemType !== 'reasoning' ||
      entry.entry.toolLifecycleStatus !== 'inProgress'
    ) {
      return entry;
    }
    let settled = supersededReasoningEntries.get(entry);
    if (!settled) {
      settled = { ...entry, entry: { ...entry.entry, toolLifecycleStatus: 'completed' } };
      supersededReasoningEntries.set(entry, settled);
    }
    return settled;
  });
}

function workShownAsFinalAnswerOnly(
  entry: TimelineEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  if (entry.kind === 'event') return entry.projectedItem.item.type !== 'subagent';
  if (entry.kind !== 'work') return true;
  const work = entry.entry;
  const item = work.projectedItem?.item;
  return (
    (item?.type === 'approval_request' &&
      pendingApprovalRequestIds?.has(String(item['requestId'])) === true) ||
    work.questionAnswer !== undefined ||
    timelineEntryIsCompaction(entry) ||
    timelineEntryStartsResponse(entry) ||
    work.tone === 'error' ||
    work.sourceActivityKind === 'runtime.error' ||
    (work.itemType === 'error' && work.toolLifecycleStatus !== 'completed')
  );
}

function deriveInFlightSteerAnswerIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const ids = new Set<string>();
  let awaitingReply = false;
  let candidate: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'work' && entry.entry.itemType === 'reasoning') continue;
    const reply = entry.kind === 'message' && entry.message.role === 'assistant' ? entry : null;
    if (candidate !== null && reply !== null) ids.add(candidate);
    candidate = null;
    if (timelineEntryIsSteer(entry)) {
      awaitingReply = true;
    } else if (entry.kind === 'message' && entry.message.role === 'user') {
      awaitingReply = false;
    } else if (reply !== null && awaitingReply) {
      candidate = reply.message.id;
      awaitingReply = false;
    }
  }
  return ids;
}

export function liveAnswerPreview(entries: ReadonlyArray<TimelineEntry>): string | null {
  const boundary = lastResponseBoundaryIndex(entries);
  for (let index = entries.length - 1; index > boundary; index -= 1) {
    const entry = entries[index]!;
    const text =
      entry.kind === 'message' && entry.message.role === 'assistant'
        ? entry.message.text
        : entry.kind === 'work' && entry.entry.itemType === 'reasoning'
          ? (entry.entry.detail ?? '')
          : '';
    const line = liveThoughtLine(text);
    if (line !== '') return line;
  }
  return null;
}

/** Reads entries before tool visibility filters them, so hidden newer parent work still counts. */
export function runningSubagentsAtRunTail(
  entries: ReadonlyArray<TimelineEntry>,
  runId: RunId,
): number {
  let running = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    // The run's own finished reply is the parent parking on the children, not new work.
    if (
      entry.kind === 'message' &&
      entry.message.role === 'assistant' &&
      !entry.message.streaming &&
      entry.message.runId === runId
    ) {
      continue;
    }
    if (entry.kind !== 'event') break;
    const { item } = entry.projectedItem;
    if (item.type !== 'subagent' || item.runId !== runId) break;
    if (isLiveSubagentTurnItem(item)) running += 1;
  }
  return running;
}

export function timelineRowEntries(
  input: Pick<
    MessagesTimelineRowsInput,
    | 'timelineEntries'
    | 'toolCallVisibility'
    | 'revealedMessageId'
    | 'isWorking'
    | 'latestRun'
    | 'runningRunId'
    | 'pendingApprovalRequestIds'
  >,
) {
  const visibility = input.toolCallVisibility ?? 'showAll';
  const entries = input.timelineEntries;
  let shown = entries;
  if (visibility === 'zen') {
    const answering = input.isWorking && input.latestRun?.turnEnded !== true;
    const answeringRunId = answering
      ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
      : null;
    const answeringFrom = answering ? lastResponseBoundaryIndex(entries) + 1 : entries.length;
    const terminalIds = deriveTerminalAssistantMessageIds(entries);
    const steerAnswerIds = deriveInFlightSteerAnswerIds(entries);
    const retainedReplyIds = retainedAssistantReplyEntryIds(entries);
    shown = entries.filter((entry, index) => {
      if (entry.kind !== 'message') {
        return workShownAsFinalAnswerOnly(entry, input.pendingApprovalRequestIds);
      }
      const { message } = entry;
      return (
        message.role !== 'assistant' ||
        message.id === input.revealedMessageId ||
        steerAnswerIds.has(message.id) ||
        retainedReplyIds.has(entry.id) ||
        (terminalIds.has(message.id) &&
          index < answeringFrom &&
          (answeringRunId === null || message.runId !== answeringRunId))
      );
    });
  } else if (visibility !== 'showAll') {
    shown = entries.filter(
      (entry) =>
        entry.kind !== 'work' ||
        !workEntryHiddenByToolCallVisibility(
          entry.entry,
          visibility as Exclude<ToolCallVisibility, 'showAll' | 'zen'>,
        ),
    );
  }
  return withoutSubagentDelegationRows(settleSupersededReasoning(shown));
}

export function deriveTimelineTurnFolds(
  input: Pick<
    MessagesTimelineRowsInput,
    | 'timelineEntries'
    | 'latestRun'
    | 'isWorking'
    | 'runlessWorkActive'
    | 'runningRunId'
    | 'toolCallVisibility'
    | 'revealedMessageId'
  >,
) {
  if (input.toolCallVisibility === 'zen') return new Map<string, TurnFold>();
  const timelineEntries = timelineRowEntries(input);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  return deriveTurnFolds({
    timelineEntries,
    terminalAssistantMessageIds: deriveTerminalAssistantMessageIds(timelineEntries),
    latestRun: input.latestRun ?? null,
    unfoldedRunIds: new Set([...activeVisualResponseRunIds, ...failedRunIds]),
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    liveSubagentEntryIds: liveSubagentCardEntryIds(timelineEntries),
    retainedAssistantReplyEntryIds: retainedAssistantReplyEntryIds(timelineEntries),
    resolve: defaultResolver,
  });
}

export const LIVE_ACTIVITY_ROW_ID = 'live-activity-row';

export const IDLE_COMPACTING_LABELS: Record<string, string> = {
  onReturn: 'Compacting context',
};

export const IDLE_COMPACTION_TITLES: Record<string, string> = {
  onReturn: 'Context compacted on return',
};

interface PendingApprovalWork {
  projectedItem?: ProjectedTurnItem;
}

export function pendingApprovalRequestId(entry: PendingApprovalWork): string | null {
  const item = entry.projectedItem?.item;
  return item?.type === 'approval_request' && typeof item['requestId'] === 'string'
    ? item['requestId']
    : null;
}

export function timelineRowIsOwnUserMessage(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: 'message' }> {
  return (
    row?.kind === 'message' &&
    row.message.role === 'user' &&
    resolveUserMessagePresentation(row.message).attribution === null
  );
}

export function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === 'work' ||
      row.kind === 'work-toggle' ||
      row.kind === 'work-live' ||
      row.kind === 'thinking')
  );
}

export function attachCreatedThreadSummaries(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
  collapsedFoldMemberIds: ReadonlySet<string>,
): MessagesTimelineRow[] {
  const terminalIndexes = new Map<RunId, number>();
  const createdByRun = new Map<RunId, Array<Extract<MessagesTimelineRow, { kind: 'event' }>>>();
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'message' && row.showAssistantMeta && row.message.runId) {
      terminalIndexes.set(row.message.runId, index);
    }
  }
  for (const entry of timelineEntries) {
    const projectedItem =
      entry.kind === 'work'
        ? entry.entry.projectedItem
        : entry.kind === 'event'
          ? entry.projectedItem
          : undefined;
    if (projectedItem?.item.type === 'thread_created' && projectedItem.item.runId) {
      const runId = projectedItem.item.runId;
      const entries = createdByRun.get(runId) ?? [];
      entries.push({ kind: 'event', id: entry.id, createdAt: entry.createdAt, projectedItem });
      createdByRun.set(runId, entries);
    }
  }
  return rows.flatMap((row, index): MessagesTimelineRow[] => {
    if (row.kind === 'event' && row.projectedItem.item.type === 'thread_created') {
      const runId = row.projectedItem.item.runId;
      const terminalIndex =
        runId === null || runId === undefined ? undefined : terminalIndexes.get(runId);
      if (
        terminalIndex !== undefined &&
        (collapsedFoldMemberIds.has(row.id) || index > terminalIndex)
      )
        return [];
    }
    if (row.kind === 'message' && row.showAssistantMeta && row.message.runId) {
      return [
        row,
        ...(createdByRun.get(row.message.runId) ?? []).map((entry) => ({
          ...entry,
          id: `summary:${entry.id}`,
          resourceSummary: true,
        })),
      ];
    }
    return [row];
  });
}
