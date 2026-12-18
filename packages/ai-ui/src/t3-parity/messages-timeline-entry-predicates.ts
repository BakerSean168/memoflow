/**
 * Entry-level predicates shared by the timeline projection.
 *
 * Each helper reads one `TimelineEntry` (or `WorkLogEntry`) and answers a
 * classification question: which run it belongs to, whether it starts a
 * response, whether it is visible. No grouping, folding or ordering happens here.
 */

import type {
  ChatMessage,
  ProjectedTurnItem,
  RunId,
  StructuredPayload,
  TimelineEntry,
  ToolCallVisibility,
  WorkLogEntry,
} from './types';

export function lastOf<T>(values: ReadonlyArray<T>): T | undefined {
  return values[values.length - 1];
}

export function findLastOf<T>(
  values: ReadonlyArray<T>,
  predicate: (value: T) => boolean,
): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return value;
  }
  return undefined;
}

export function findLastIndexOf<T>(
  values: ReadonlyArray<T>,
  predicate: (value: T) => boolean,
): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return index;
  }
  return -1;
}

export function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === 'message') {
    return entry.message.role === 'assistant' ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === 'html-render' || entry.kind === 'mcp-app' || entry.kind === 'sent-message') {
    return entry.runId;
  }
  return entry.kind === 'work' ? (entry.entry.runId ?? null) : null;
}

export function workEntryIsActiveTurnActivity(entry: WorkLogEntry): boolean {
  return (
    entry.toolLifecycleStatus === 'inProgress' ||
    (entry.toolLifecycleStatus === undefined &&
      (entry.sourceActivityKind === 'task.progress' || workLogEntryIsToolLike(entry)))
  );
}

export function workLogEntryIsToolLike(entry: WorkLogEntry): boolean {
  if (entry.itemType === 'reasoning') return false;
  if (
    entry.itemType === 'system_notice' ||
    entry.itemType === 'notification' ||
    entry.itemType === 'todo_list'
  ) {
    return false;
  }
  if (entry.tone === 'thinking' || entry.tone === 'info') return false;
  return (
    entry.tone === 'tool' ||
    entry.toolLifecycleStatus !== undefined ||
    entry.command !== undefined ||
    entry.toolTitle !== undefined ||
    entry.itemType === 'command_execution' ||
    entry.itemType === 'file_search' ||
    entry.itemType === 'file_read' ||
    entry.itemType === 'web_search' ||
    entry.itemType === 'file_change' ||
    entry.itemType === 'mcp_tool_call' ||
    entry.itemType === 'dynamic_tool'
  );
}

export function workEntryDisplayIndicatesToolFailure(entry: WorkLogEntry): boolean {
  return (
    entry.toolLifecycleStatus === 'failed' ||
    entry.tone === 'error' ||
    entry.sourceActivityKind === 'runtime.error' ||
    (entry.itemType === 'error' && entry.toolLifecycleStatus !== 'completed') ||
    (entry.projectedItem?.item.type === 'error' && entry.projectedItem.item.status === 'failed')
  );
}

export function workEntryIndicatesToolSuccess(entry: WorkLogEntry): boolean {
  return entry.toolLifecycleStatus === 'completed' && !workEntryDisplayIndicatesToolFailure(entry);
}

export function workEntryIndicatesToolNeutralStatus(entry: WorkLogEntry): boolean {
  return entry.toolLifecycleStatus === 'stopped' || entry.toolLifecycleStatus === 'declined';
}

export function timelineEntryIsPersistentResourceCard(entry: TimelineEntry): boolean {
  if (entry.kind === 'html-render' || entry.kind === 'mcp-app') return true;
  if (entry.kind !== 'event') return false;
  return (
    entry.projectedItem.item.type === 'thread_created' ||
    entry.projectedItem.item.type === 'html_render' ||
    entry.projectedItem.item.type === 'mcp_app' ||
    entry.projectedItem.item.type === 'image_resource'
  );
}

export function isLiveSubagentTurnItem(item: ProjectedTurnItem['item']): boolean {
  return item.type === 'subagent' && item.status === 'running';
}

export function waitingOnSubagentsLabel(count: number): string {
  return count === 1 ? 'Waiting on 1 subagent' : `Waiting on ${count} subagents`;
}

export function liveThoughtLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

export function workEntryHiddenByToolCallVisibility(
  entry: WorkLogEntry,
  visibility: Exclude<ToolCallVisibility, 'showAll' | 'zen'>,
): boolean {
  if (visibility === 'hideTools') return workLogEntryIsToolLike(entry);
  if (visibility === 'hideReasoning') return entry.itemType === 'reasoning';
  return false;
}

export function resolveUserMessagePresentation(message: ChatMessage): {
  attribution: unknown | null;
} {
  return { attribution: message.attribution ?? null };
}

export function messageIsSteer(message: ChatMessage): boolean {
  return message.inputIntent === 'steer' || message.inputIntent === 'promoted_queued_to_steer';
}

export function isCompactionCommandMessage(message: ChatMessage): boolean {
  return (
    message.role === 'user' && message.text.trim() === '/compact' && !message.attachments?.length
  );
}

export function idleCompactionOf(message: ChatMessage): string | undefined {
  return (message as ChatMessage & { idleCompaction?: string }).idleCompaction;
}

export function claudeResumeCompactionAge(answer: unknown): string | null {
  if (answer === null || typeof answer !== 'object') return null;
  const age = (answer as { idleAge?: unknown }).idleAge;
  return typeof age === 'string' && age.length > 0 ? age : null;
}

export function isOrchestrationV2WorkActive(status: string | undefined): boolean {
  return status === 'running' || status === 'starting' || status === 'waiting';
}

export function contextCompactionTokenCounts(payload: StructuredPayload): {
  before: number | null;
  after: number | null;
} {
  const before = (payload as { tokensBefore?: unknown }).tokensBefore;
  const after = (payload as { tokensAfter?: unknown }).tokensAfter;
  return {
    before: typeof before === 'number' ? before : null,
    after: typeof after === 'number' ? after : null,
  };
}

export function renderCodexDirectivesForCopy(text: string): string {
  // The T3 markdown renderer lives in a later port slice; this module keeps the
  // hook so the copy-state contract stays identical.
  return text;
}

export function timelineEntryIsSteer(entry: TimelineEntry): boolean {
  return (
    entry.kind === 'message' &&
    entry.message.role === 'user' &&
    (entry.message.inputIntent === 'steer' ||
      entry.message.inputIntent === 'promoted_queued_to_steer')
  );
}

export function timelineEntryStartsResponse(entry: TimelineEntry): boolean {
  return (
    (entry.kind === 'message' && entry.message.role === 'user' && !timelineEntryIsSteer(entry)) ||
    (entry.kind === 'work' && entry.entry.itemType === 'notification')
  );
}

export function timelineEntryEnd(entry: TimelineEntry): string {
  return entry.kind === 'message' ? entry.message.updatedAt : entry.createdAt;
}

export function timelineEntryIsCompaction(entry: TimelineEntry): boolean {
  return entry.kind === 'work' && entry.entry.sourceActivityKind === 'context-compaction';
}

export function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === 'message') return entry.message.runId ?? null;
  if (entry.kind === 'work') return entry.entry.runId ?? null;
  return null;
}

// Group promptless restarts under the initiating prompt until settled.
export function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return findLastIndexOf(timelineEntries, timelineEntryStartsResponse);
}
