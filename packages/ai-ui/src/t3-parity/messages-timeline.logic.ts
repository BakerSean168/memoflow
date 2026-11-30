/**
 * T3 Code timeline projection, ported function by function from
 * `apps/web/src/components/chat/MessagesTimeline.logic.ts` at
 * `59c38681cac474c9e627559c501ee8d7d59e6ed5`.
 *
 * This is the single timeline projection: `chat-items-to-timeline.ts` adapts
 * MemoFlow's canonical `ChatItem[]` into these entries, and the timeline
 * components render the rows. `agentActivity.ts` retains only run timing.
 *
 * Differences from upstream are recorded in
 * `docs/internals/ai-chat-t3-port-map.md` (§8) and `UPSTREAM.md` next to this
 * file: Vue/Nx surface, MemoFlow's clock/timing input, and T3-only product
 * capabilities (worktree setup, revert counts, Codex directive copy rendering,
 * provider-specific compaction detection) are adapters or out of scope here.
 */
import type {
  ChatMessage,
  MessageId,
  ProjectedTurnItem,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  StructuredPayload,
  TimelineEntry,
  TimelineLatestRun,
  ToolCallVisibility,
  ToolGroupSummaryKind,
  TurnDiffSummary,
  ViewedImage,
  WorkLogEntry,
} from './types';

export type MessageResolver = (
  template: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const defaultResolver: MessageResolver = (template, params) =>
  params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, key: string) =>
        Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
      );

function lastOf<T>(values: ReadonlyArray<T>): T | undefined {
  return values[values.length - 1];
}

function findLastOf<T>(values: ReadonlyArray<T>, predicate: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return value;
  }
  return undefined;
}

function findLastIndexOf<T>(values: ReadonlyArray<T>, predicate: (value: T) => boolean): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return index;
  }
  return -1;
}

function t(template: string, params?: Readonly<Record<string, string | number>>): string {
  return defaultResolver(template, params);
}

// ---------------------------------------------------------------------------
// Shared predicates and presentation helpers.
// ---------------------------------------------------------------------------

export function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === 'message') {
    return entry.message.role === 'assistant' ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === 'html-render' || entry.kind === 'mcp-app' || entry.kind === 'sent-message') {
    return entry.runId;
  }
  return entry.kind === 'work' ? (entry.entry.runId ?? null) : null;
}

function workEntryIsActiveTurnActivity(entry: WorkLogEntry): boolean {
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

function timelineEntryIsPersistentResourceCard(entry: TimelineEntry): boolean {
  if (entry.kind === 'html-render' || entry.kind === 'mcp-app') return true;
  if (entry.kind !== 'event') return false;
  return (
    entry.projectedItem.item.type === 'thread_created' ||
    entry.projectedItem.item.type === 'html_render' ||
    entry.projectedItem.item.type === 'mcp_app' ||
    entry.projectedItem.item.type === 'image_resource'
  );
}

function isLiveSubagentTurnItem(item: ProjectedTurnItem['item']): boolean {
  return item.type === 'subagent' && item.status === 'running';
}

function waitingOnSubagentsLabel(count: number): string {
  return count === 1 ? 'Waiting on 1 subagent' : `Waiting on ${count} subagents`;
}

function liveThoughtLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

function workEntryHiddenByToolCallVisibility(
  entry: WorkLogEntry,
  visibility: Exclude<ToolCallVisibility, 'showAll' | 'zen'>,
): boolean {
  if (visibility === 'hideTools') return workLogEntryIsToolLike(entry);
  if (visibility === 'hideReasoning') return entry.itemType === 'reasoning';
  return false;
}

function resolveUserMessagePresentation(message: ChatMessage): { attribution: unknown | null } {
  return { attribution: message.attribution ?? null };
}

function messageIsSteer(message: ChatMessage): boolean {
  return message.inputIntent === 'steer' || message.inputIntent === 'promoted_queued_to_steer';
}

function isCompactionCommandMessage(message: ChatMessage): boolean {
  const tagged = message as ChatMessage & { compactionCommand?: boolean };
  return tagged.compactionCommand === true || /^\/compact\b/i.test(message.text.trim());
}

function idleCompactionOf(message: ChatMessage): string | undefined {
  return (message as ChatMessage & { idleCompaction?: string }).idleCompaction;
}

function claudeResumeCompactionAge(answer: unknown): string | null {
  if (answer === null || typeof answer !== 'object') return null;
  const age = (answer as { idleAge?: unknown }).idleAge;
  return typeof age === 'string' && age.length > 0 ? age : null;
}

function isOrchestrationV2WorkActive(status: string | undefined): boolean {
  return status === 'running' || status === 'starting' || status === 'waiting';
}

function contextCompactionTokenCounts(payload: StructuredPayload): {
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

function renderCodexDirectivesForCopy(text: string): string {
  // The T3 markdown renderer lives in a later port slice; this module keeps the
  // hook so the copy-state contract stays identical.
  return text;
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.round(Math.max(0, durationMs) / 1000);
  if (totalSeconds < 1) return `${Math.max(0, Math.round(durationMs))}ms`;
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`;
}

function formatWorkspaceRelativePath(filePath: string, workspaceRoot: string | undefined): string {
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!workspaceRoot) return normalized;
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (isHostPath(normalized)) return normalized;
  const relative = normalized.replace(/^\.\//, '').replace(/^\/+/, '');
  return `${root}/${relative}`;
}

function isHostPath(filePath: string): boolean {
  return filePath.startsWith('/') || filePath.startsWith('~') || /^[A-Za-z]:\//.test(filePath);
}

function collectToolFilePaths(input: unknown): string[] {
  const paths = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (
        (key === 'path' ||
          key === 'filePath' ||
          key === 'file_path' ||
          key === 'changedFiles' ||
          key === 'files') &&
        typeof nested === 'string'
      ) {
        paths.add(nested);
      } else if (
        (key === 'changedFiles' || key === 'files' || key === 'paths') &&
        Array.isArray(nested)
      ) {
        for (const entry of nested) {
          if (typeof entry === 'string') paths.add(entry);
        }
      } else {
        visit(nested, depth + 1);
      }
    }
  };
  visit(input, 0);
  return [...paths];
}

function workEntryToolDataRecord(entry: WorkLogEntry): Record<string, unknown> | undefined {
  return entry.toolData !== null &&
    typeof entry.toolData === 'object' &&
    !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;
}

function workEntryReadRawPaths(entry: WorkLogEntry): readonly string[] {
  const fromChanged = entry.changedFiles ?? [];
  if (fromChanged.length > 0) return fromChanged;
  const structured = entry.structuredPayload;
  if (structured?.type === 'dynamic_tool') {
    const structuredPaths = collectToolFilePaths({ input: structured.input });
    if (structuredPaths.length > 0) return structuredPaths;
  }
  return collectToolFilePaths(workEntryToolDataRecord(entry));
}

function workEntryReadPaths(entry: WorkLogEntry, workspaceRoot: string | undefined): string[] {
  return workEntryReadRawPaths(entry).map((filePath) =>
    formatWorkspaceRelativePath(filePath, workspaceRoot),
  );
}

function toolGroupAction(entry: WorkLogEntry): 'read' | 'edit' | 'search' | 'tool' {
  if (entry.itemType === 'file_change' || (entry.changedFiles?.length ?? 0) > 0) {
    return 'edit';
  }
  if (entry.itemType === 'file_search' || entry.itemType === 'web_search') return 'search';
  if (entry.itemType === 'file_read') return 'read';
  return 'tool';
}

function commandDisplayText(command: string): string {
  const trimmed = command.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? `Ran \`${trimmed}\`` : 'Ran command';
}

function commandProgramName(command: string): string | null {
  const [first] = command.trim().split(/\s+/);
  if (!first) return null;
  const name = lastOf(first.split('/'))?.split('\\').slice(-1)[0] ?? first;
  return name.length > 0 ? name : null;
}

type LiveToolStatus = 'inProgress' | 'completed' | 'failed' | 'declined' | 'stopped';

function liveActivityToolStatus(status: string | undefined, active: boolean): LiveToolStatus {
  if (active) return 'inProgress';
  if (
    status === 'inProgress' ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'declined' ||
    status === 'stopped'
  ) {
    return status;
  }
  return 'completed';
}

function statusVerb(status: LiveToolStatus): string {
  switch (status) {
    case 'inProgress':
      return 'Running';
    case 'failed':
      return 'Failed';
    case 'declined':
      return 'Declined';
    case 'stopped':
      return 'Stopped';
    default:
      return 'Ran';
  }
}

function genericCommandStatusLabel(status: LiveToolStatus): string {
  const verb = statusVerb(status);
  return `${verb} command`;
}

function commandlessCommandLabel(entry: WorkLogEntry, status: LiveToolStatus): string | null {
  if (entry.itemType !== 'command_execution') return null;
  if (entry.command?.trim()) return null;
  // Only entries whose own label/title presents a command get the status label;
  // a named tool keeps its name (upstream `commandlessCommandLabel`).
  const presentation = `${entry.toolTitle ?? ''} ${entry.label}`.trim();
  if (!/\bcommand\b/i.test(presentation)) return null;
  return genericCommandStatusLabel(status);
}

function normalizeCompactToolLabel(label: string): string {
  return label.trim().replace(/[:.]+$/, '');
}

function resolveWorkEntryToolPresentation(): null {
  // T3's tool presentation catalog is provider-specific and arrives with the
  // WorkEntry port (M11/M12); the parity projection only needs the fallbacks.
  return null;
}

function dynamicToolTitle(toolName: unknown, _input: unknown, title: string | undefined): string {
  return title?.trim() || (typeof toolName === 'string' ? toolName : 'Tool');
}

function formatSearchToolLabel(record: Record<string, unknown> | undefined): string | null {
  const pattern = record && typeof record.pattern === 'string' ? record.pattern : null;
  return pattern ? `Searched for ${pattern}` : 'Searched';
}

function formatReadToolLabel(path: string, more: number): string {
  return more > 0 ? `${path} +${more} more` : path;
}

function summarizeToolGroup(entries: ReadonlyArray<WorkLogEntry>): { summary: string } {
  const counts = { read: 0, search: 0, edit: 0, tool: 0 };
  for (const entry of entries) counts[toolGroupAction(entry)] += 1;
  const parts: string[] = [];
  if (counts.read > 0) parts.push(`${counts.read} read${counts.read === 1 ? '' : 's'}`);
  if (counts.search > 0) parts.push(`${counts.search} search${counts.search === 1 ? '' : 'es'}`);
  if (counts.edit > 0) parts.push(`${counts.edit} edit${counts.edit === 1 ? '' : 's'}`);
  if (counts.tool > 0) parts.push(`${counts.tool} tool${counts.tool === 1 ? '' : 's'}`);
  return { summary: parts.join(', ') || 'Worked' };
}

function toolGroupSummaryKind(entries: ReadonlyArray<WorkLogEntry>): ToolGroupSummaryKind {
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size === 1) return (actions.values().next().value as ToolGroupSummaryKind) ?? 'tool';
  return 'mixed';
}

function workEntriesViewedImages(entries: ReadonlyArray<WorkLogEntry>): ViewedImage[] {
  return entries.flatMap((entry) =>
    entry.viewedImagePath ? [{ path: entry.viewedImagePath }] : [],
  );
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function workEntryDisplayLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  resolve: MessageResolver = defaultResolver,
): string {
  if (entry.itemType === 'system_notice') return entry.label;
  if (entry.itemType === 'reasoning' || entry.tone === 'thinking') {
    const thought = entry.detail?.trim().replace(/\s+/g, ' ');
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, false);
  const commandless = commandlessCommandLabel(entry, status);
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isSearch = action === 'search';
  if (isSearch) {
    const searchLabel =
      entry.itemType === 'file_search'
        ? entry.label
        : formatSearchToolLabel(workEntryToolDataRecord(entry));
    if (searchLabel) return searchLabel;
  }
  const readPaths = action === 'read' ? workEntryReadPaths(entry, workspaceRoot) : [];
  if (action === 'read' && readPaths[0]) {
    return formatReadToolLabel(readPaths[0], readPaths.length - 1);
  }
  const item = entry.structuredPayload;
  const title =
    item?.type === 'dynamic_tool' ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  const compactDetail = entry.detail?.trim();
  const detailIsSearchOutput = isSearch && /[\r\n]/.test(compactDetail ?? '');
  if (compactDetail && action !== 'read' && !detailIsSearchOutput) {
    return compactDetail;
  }
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    return (entry.changedFiles?.length ?? 1) === 1
      ? path
      : resolve('{path} +{count} more', { path, count: (entry.changedFiles?.length ?? 1) - 1 });
  }
  if (action === 'read' && !entry.viewedImagePath) {
    return 'Read file';
  }
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

export function workEntryReadOutput(
  entry: Pick<
    WorkLogEntry,
    'changedFiles' | 'detail' | 'viewedImagePath' | 'structuredPayload' | 'toolData'
  >,
  workspaceRoot: string | undefined,
): string | null {
  const paths = [
    ...new Set(
      workEntryReadRawPaths(entry as WorkLogEntry)
        .map((path) => {
          const trimmed = path.trim().replace(/\\/g, '/');
          if (!workspaceRoot || isHostPath(trimmed)) {
            return trimmed;
          }
          const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
          const relative = trimmed.replace(/^\.\//, '').replace(/^\/+/, '');
          return `${root}/${relative}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  if (paths.length > 0) {
    return paths.join('\n');
  }
  return null;
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function liveWorkEntryLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
  resolve: MessageResolver = defaultResolver,
): string {
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, active);
  if (entry.itemType === 'reasoning') {
    return (
      entry.detail?.trim().replace(/\s+/g, ' ') ||
      (status === 'inProgress' ? resolve('Thinking') : resolve('Thought'))
    );
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  const command = entry.command?.trim();
  if (command) {
    const program = commandProgramName(command);
    if (program === null) return genericCommandStatusLabel(status);
    return resolve(
      status === 'inProgress'
        ? 'Running {program}'
        : status === 'failed'
          ? 'Failed {program}'
          : status === 'declined'
            ? 'Declined {program}'
            : status === 'stopped'
              ? 'Stopped {program}'
              : 'Ran {program}',
      { program },
    );
  }
  return (
    commandlessCommandLabel(entry, status) ?? workEntryDisplayLabel(entry, workspaceRoot, resolve)
  );
}

function singleToolCallLabel(entry: WorkLogEntry, resolve: MessageResolver): string | undefined {
  if (entry.itemType === 'reasoning') {
    return entry.detail?.trim().replace(/\s+/g, ' ') || resolve('Thought');
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  const item = entry.structuredPayload;
  const title =
    item?.type === 'dynamic_tool' ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  if (entry.itemType === 'web_search') return entry.toolTitle ?? resolve('Web search');
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  return (
    commandlessCommandLabel(entry, liveActivityToolStatus(entry.toolLifecycleStatus, false)) ??
    undefined
  );
}

export function workEntryIsVisibleInGroup(
  entry: WorkLogEntry,
  expandedToolGroupEntry = false,
): boolean {
  if (entry.itemType === 'reasoning') return Boolean(entry.detail?.trim());
  return (
    (expandedToolGroupEntry &&
      (entry.toolLifecycleStatus === 'inProgress' ||
        entry.sourceActivityKind === 'task.progress')) ||
    entry.toolLifecycleStatus === 'stopped' ||
    !workEntryIndicatesToolNeutralStatus(entry)
  );
}

// ---------------------------------------------------------------------------
// Work group scrolling helpers (kept because the group consumers use them).
// ---------------------------------------------------------------------------

export interface WorkGroupScrollAnchor {
  readonly entryId: string;
  readonly offset: number;
}

export function resolveWorkGroupScrollIndex(
  entries: ReadonlyArray<{ readonly id: string }>,
  anchor: WorkGroupScrollAnchor | undefined,
): { index: number; viewOffset: number } | undefined {
  if (!anchor) return undefined;
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  return index < 0 ? undefined : { index, viewOffset: -anchor.offset };
}

export function shouldFollowWorkGroupAppend(
  previous: ReadonlyArray<{ readonly id: string }>,
  entries: ReadonlyArray<{ readonly id: string }>,
  distanceFromEnd: number,
): boolean {
  return (
    previous.length > 0 &&
    entries.length > previous.length &&
    distanceFromEnd <= 1 &&
    previous.every((entry, index) => entry.id === entries[index]?.id)
  );
}

// ---------------------------------------------------------------------------
// Row model.
// ---------------------------------------------------------------------------

export type MessagesTimelineRowContent =
  | {
      kind: 'work';
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      isExpandedToolGroup: boolean;
      displayLabel?: string;
    }
  | {
      kind: 'work-live';
      id: string;
      createdAt: string;
      entry: WorkLogEntry;
      groupedEntries: WorkLogEntry[];
      groupId: string;
      expanded: boolean;
      active: boolean;
      thought?: WorkLogEntry;
    }
  | {
      kind: 'working';
      id: string;
      createdAt: string | null;
      compacting?: true;
    }
  | {
      kind: 'thinking';
      id: string;
      createdAt: string | null;
      label?: string;
      groupId?: string;
      expanded?: boolean;
    }
  | {
      kind: 'work-toggle';
      id: string;
      createdAt: string;
      runId?: RunId | null;
      groupId: string;
      hiddenCount: number;
      expanded: boolean;
      summary: string;
      summaryKind: ToolGroupSummaryKind;
      toolSurface?: string;
      toolIcon?: string;
      hasFailure: boolean;
    }
  | {
      kind: 'viewed-images';
      id: string;
      createdAt: string;
      images: ReadonlyArray<ViewedImage>;
    }
  | {
      kind: 'turn-fold';
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: 'attempt-fold';
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      attemptId: RunAttemptId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: 'context-compaction';
      id: string;
      createdAt: string;
      label: string;
      tokenCounts: { before: number | null; after: number | null } | null;
      active: boolean;
      title?: string;
      compacted?: true;
      failed?: true;
      failure?: string;
    }
  | {
      kind: 'message';
      id: string;
      createdAt: string;
      message: ChatMessage;
      projectedItem?: ProjectedTurnItem;
      showAssistantMeta: boolean;
      suppressEmptyResponse?: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      revertTurnCount?: number | undefined;
      groupedWithNext?: boolean;
      groupedWithPrevious?: boolean;
      continuesSteer?: boolean;
    }
  | {
      kind: 'assistant-meta';
      projectedItem?: ProjectedTurnItem;
      id: string;
      createdAt: string;
      message: ChatMessage;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
    }
  | {
      kind: 'event';
      id: string;
      createdAt: string;
      projectedItem: ProjectedTurnItem;
      subagents?: ReadonlyArray<ProjectedTurnItem>;
      resourceSummary?: boolean;
    }
  | {
      kind: 'proposed-plan';
      id: string;
      createdAt: string;
      proposedPlan: unknown;
    }
  | {
      kind: 'html-render';
      id: string;
      createdAt: string;
      htmlRender: unknown;
    }
  | {
      kind: 'sent-message';
      id: string;
      createdAt: string;
      text: string;
    }
  | {
      kind: 'mcp-app';
      id: string;
      createdAt: string;
      sourceThreadId: string;
      itemId: string;
      revision: string;
      mcpApp: unknown;
    };

export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly continuesWorkLog?: boolean;
};

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

function workGroupId(timelineEntryId: string): string {
  return `work-group:${timelineEntryId}`;
}

function expandedWorkGroupRow(
  groupId: string,
  createdAt: string,
  groupedEntries: WorkLogEntry[],
): Extract<MessagesTimelineRow, { kind: 'work' }> {
  return {
    kind: 'work',
    id: `${groupId}:details`,
    createdAt,
    groupedEntries,
    isExpandedToolGroup: true,
  };
}

function viewedImagesRows(
  groupId: string,
  createdAt: string,
  groupedEntries: ReadonlyArray<WorkLogEntry>,
): Array<Extract<MessagesTimelineRow, { kind: 'viewed-images' }>> {
  const images = workEntriesViewedImages(groupedEntries);
  return images.length === 0
    ? []
    : [{ kind: 'viewed-images', id: `${groupId}:viewed-images`, createdAt, images }];
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  const visible = showCopyButton && hasText && !streaming;
  return {
    text: hasText ? (visible ? renderCodexDirectivesForCopy(text) : text) : null,
    visible,
  };
}

// ---------------------------------------------------------------------------
// Turn folds.
// ---------------------------------------------------------------------------

function deriveTerminalAssistantMessageIds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== 'message') {
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === 'user') {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (message.role !== 'assistant') {
      continue;
    }

    const responseKey = message.runId
      ? `turn:${message.runId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }

  return new Set(lastAssistantMessageIdByResponseKey.values());
}

export interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  /** Every entry in the segment, including the cards a fold never hides. */
  entryIds: ReadonlySet<string>;
  label: string;
}

interface SupersededAttemptFold {
  readonly deferredWorkItemIds: ReadonlyArray<string>;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly anchorEntryId: string;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
}

// Only an explicit final phase proves a reply cut short by steering was an answer.
function retainedAssistantReplyEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  const replyEntryIds = new Set<string>();
  const lastOutputByAttemptId = new Map<RunAttemptId, TimelineEntry>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === 'message' &&
      entry.projectedItem?.item.type === 'assistant_message' &&
      entry.projectedItem.item.phase === 'final_answer'
    )
      replyEntryIds.add(entry.id);

    if (
      entry.attempt?.status !== 'superseded' ||
      (entry.kind === 'message' && entry.message.role === 'user') ||
      (entry.kind === 'work' &&
        (entry.entry.itemType === 'system_notice' || entry.entry.itemType === 'notification')) ||
      (entry.kind !== 'message' && entry.kind !== 'work')
    ) {
      continue;
    }
    const previous = lastOutputByAttemptId.get(entry.attempt.id);
    const deferredEnd =
      previous?.kind === 'work'
        ? previous.entry.projectedItem?.item.deferredWork?.lastOrdinal
        : undefined;
    const ordinal =
      entry.kind === 'work'
        ? entry.entry.projectedItem?.item.ordinal
        : entry.kind === 'message'
          ? entry.projectedItem?.item.ordinal
          : undefined;
    if (deferredEnd !== undefined && ordinal !== undefined && deferredEnd > ordinal) continue;
    lastOutputByAttemptId.set(entry.attempt.id, entry);
  }
  for (const entry of lastOutputByAttemptId.values()) {
    const item = entry.kind === 'message' ? entry.projectedItem?.item : undefined;
    const supersededAt = entry.attempt?.completedAt ?? null;
    if (
      entry.kind === 'message' &&
      !entry.message.streaming &&
      item?.type === 'assistant_message' &&
      item.phase === undefined &&
      item.status === 'completed' &&
      item.completedAt !== null &&
      item.completedAt !== undefined &&
      supersededAt !== null &&
      Date.parse(item.completedAt) < Date.parse(supersededAt)
    ) {
      replyEntryIds.add(entry.id);
    }
  }
  return replyEntryIds;
}

function deriveSupersededAttemptFolds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  unfoldedRunIds: ReadonlySet<RunId>,
  liveSubagentEntryIds: ReadonlySet<string>,
  retainedReplyEntryIds: ReadonlySet<string>,
): ReadonlyMap<string, SupersededAttemptFold> {
  const retainedAttemptIds = new Set(
    timelineEntries.flatMap((entry) =>
      entry.attempt !== undefined && retainedReplyEntryIds.has(entry.id) ? [entry.attempt.id] : [],
    ),
  );
  const entriesByAttemptId = new Map<RunAttemptId, TimelineEntry[]>();
  for (const entry of timelineEntries) {
    if (
      entry.attempt?.status !== 'superseded' ||
      retainedAttemptIds.has(entry.attempt.id) ||
      unfoldedRunIds.has(entry.attempt.runId) ||
      (entry.kind === 'message' && entry.message.role === 'user') ||
      (entry.kind === 'event' && entry.projectedItem.item.type === 'handoff') ||
      entry.kind === 'html-render' ||
      entry.kind === 'mcp-app' ||
      entry.kind === 'sent-message' ||
      timelineEntryIsPersistentResourceCard(entry) ||
      liveSubagentEntryIds.has(entry.id) ||
      (entry.kind === 'work' && entry.entry.itemType === 'system_notice')
    ) {
      continue;
    }
    const entries = entriesByAttemptId.get(entry.attempt.id) ?? [];
    entries.push(entry);
    entriesByAttemptId.set(entry.attempt.id, entries);
  }

  const foldsByAnchorEntryId = new Map<string, SupersededAttemptFold>();
  for (const entries of entriesByAttemptId.values()) {
    const firstEntry = entries[0];
    const attempt = firstEntry?.attempt;
    if (firstEntry === undefined || attempt === undefined) continue;
    foldsByAnchorEntryId.set(firstEntry.id, {
      deferredWorkItemIds: entries.flatMap((entry) =>
        entry.kind === 'work' && entry.entry.projectedItem?.item.deferredWork
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [],
      ),
      runId: attempt.runId,
      attemptId: attempt.id,
      anchorEntryId: firstEntry.id,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds: new Set(entries.map((entry) => entry.id)),
    });
  }
  return foldsByAnchorEntryId;
}

// After send, the previous turn stays active until the server creates its replacement.
function deriveUnsettledRunId(
  latestRun: TimelineLatestRun | null,
  runningRunId: RunId | null = null,
): RunId | null {
  if (runningRunId !== null) return runningRunId;
  if (!latestRun) {
    return null;
  }
  const isSettled =
    latestRun.completedAt !== null &&
    latestRun.status !== 'running' &&
    latestRun.status !== 'starting' &&
    latestRun.status !== 'waiting';
  return isSettled ? null : latestRun.runId;
}

// Children can outlive their launching turn; keep cards visible while the footer counts them.
function liveSubagentCardEntryIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const visible = new Set<string>();
  let batch: Array<Extract<TimelineEntry, { kind: 'event' }>> = [];
  const flush = () => {
    if (batch.length === 0) return;
    if (batch.some((entry) => isLiveSubagentTurnItem(entry.projectedItem.item))) {
      for (const entry of batch) visible.add(entry.id);
    }
    batch = [];
  };
  for (const entry of entries) {
    if (entry.kind !== 'event' || entry.projectedItem.item.type !== 'subagent') {
      flush();
      continue;
    }
    const item = entry.projectedItem.item;
    const previous = lastOf(batch)?.projectedItem.item;
    if (
      previous !== undefined &&
      (previous.runId !== item.runId || previous.providerTurnId !== item.providerTurnId)
    ) {
      flush();
    }
    batch.push(entry);
  }
  flush();
  return visible;
}

function timelineEntryFoldRunId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === 'work' && entry.entry.itemType === 'system_notice') return null;
  if (entry.kind === 'message' && entry.message.role === 'assistant') {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === 'work') {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === 'event' &&
    (timelineEntryIsPersistentResourceCard(entry) || entry.projectedItem.item.type === 'subagent')
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

function timelineEntryIsSteer(entry: TimelineEntry): boolean {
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

function timelineEntryEnd(entry: TimelineEntry): string {
  return entry.kind === 'message' ? entry.message.updatedAt : entry.createdAt;
}

function timelineEntryIsCompaction(entry: TimelineEntry): boolean {
  return entry.kind === 'work' && entry.entry.sourceActivityKind === 'context-compaction';
}

function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === 'message') return entry.message.runId ?? null;
  if (entry.kind === 'work') return entry.entry.runId ?? null;
  return null;
}

// Group promptless restarts under the initiating prompt until settled.
function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return findLastIndexOf(timelineEntries, timelineEntryStartsResponse);
}

function deriveActiveVisualResponseRunIds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  unsettledRunId: RunId | null;
  isWorking: boolean;
}): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  if (input.unsettledRunId === null) {
    return runIds;
  }

  runIds.add(input.unsettledRunId);
  if (!input.isWorking) {
    return runIds;
  }

  const latestResponseBoundaryIndex = lastResponseBoundaryIndex(input.timelineEntries);
  for (
    let index = latestResponseBoundaryIndex + 1;
    index < input.timelineEntries.length;
    index += 1
  ) {
    const runId = timelineEntryRunId(input.timelineEntries[index]!);
    if (runId !== null) {
      runIds.add(runId);
    }
  }
  return runIds;
}

function timelineEntryFailedItem(entry: TimelineEntry) {
  const item =
    entry.kind === 'event'
      ? entry.projectedItem.item
      : entry.kind === 'work'
        ? entry.entry.projectedItem?.item
        : null;
  return item?.type === 'error' && item.status === 'failed' && item.parentItemId === null
    ? item
    : null;
}

function failedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  latestRun: TimelineLatestRun | null,
) {
  const failed = new Set<RunId>();
  if (latestRun?.status === 'failed') failed.add(latestRun.runId);
  for (const entry of entries) {
    const runId = timelineEntryFailedItem(entry)?.runId;
    if (runId) failed.add(runId);
  }
  return failed;
}

/** Usage-limit pauses keep their tool groups; any other failure itemizes the run's work. */
function itemizedFailedRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  failedRunIds: ReadonlySet<RunId>,
  usageLimitRunId: RunId | null,
) {
  const usageLimited = new Set<RunId>(usageLimitRunId ? [usageLimitRunId] : []);
  const otherFailures = new Set<RunId>();
  for (const entry of entries) {
    const item = timelineEntryFailedItem(entry);
    if (item?.runId) {
      (item.failure?.class === 'usage_limit' ? usageLimited : otherFailures).add(item.runId);
    }
  }
  return new Set(
    [...failedRunIds].filter((runId) => !usageLimited.has(runId) || otherFailures.has(runId)),
  );
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
  liveSubagentEntryIds: ReadonlySet<string>;
  retainedAssistantReplyEntryIds: ReadonlySet<string>;
  resolve: MessageResolver;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const runId = responseBoundaryRunId(entry);
      if (runId !== null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
    }
    if (
      entry.kind === 'event' &&
      entry.projectedItem.item.runId !== null &&
      entry.projectedItem.item.runId !== undefined &&
      (entry.projectedItem.item.type === 'run_interrupt_request' ||
        entry.projectedItem.item.type === 'run_interrupt_result')
    ) {
      interruptedRunIds.add(entry.projectedItem.item.runId);
    }
  }

  interface TurnGroup {
    entries: Array<TimelineEntry>;
    terminalEntry: Extract<TimelineEntry, { kind: 'message' }> | null;
    hasStreamingMessage: boolean;
    // Entry timestamps omit startup and can collapse steered turns to an instant.
    startBoundary: string | null;
    anchorEntryId: string;
    /**
     * Each steer after the turn has produced output starts a new segment at
     * this index into `entries`, so the steer sits between the work it split.
     */
    steerSegments: Array<{ startIndex: number; steer: TimelineEntry }>;
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();
  const runlessFailedKeys = new Set<RunId>();

  // Key runless responses per prompt to prevent V2 runs unfolding imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const nextEntry = input.timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? `runless:${entry.id}` : null;
      responseKey = boundaryRunId ?? runlessKey;
      continue;
    }
    if (entry.kind === 'message' && timelineEntryIsSteer(entry)) {
      const steerRunId = entry.message.runId ?? responseKey;
      const group = steerRunId === null ? undefined : groupsByRunId.get(steerRunId);
      if (group !== undefined && group.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (lastOf(group.steerSegments)?.startIndex === group.entries.length) {
          group.steerSegments.pop();
        }
        group.steerSegments.push({ startIndex: group.entries.length, steer: entry });
      }
      continue;
    }
    const ownRunId = timelineEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) {
      continue;
    }
    // Resumed subagents keep their position and fold with their original turn.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    if (runId === runlessKey && timelineEntryFailedItem(entry) !== null) {
      runlessFailedKeys.add(runId);
    }
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        terminalEntry: null,
        hasStreamingMessage: false,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
        steerSegments: [],
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
    if (entry.kind === 'message') {
      if (input.terminalAssistantMessageIds.has(entry.message.id)) {
        group.terminalEntry = entry;
      }
      if (entry.message.streaming) {
        group.hasStreamingMessage = true;
      }
    }
  }

  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  for (const [runId, group] of groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      interruptedRunIds.has(runId) ||
      runlessFailedKeys.has(runId) ||
      (input.runlessWorkActive && runId === runlessKey)
    ) {
      continue;
    }
    if (group.hasStreamingMessage) {
      continue;
    }
    const hiddenEntryIds = new Set<string>();
    const terminalEntryIndex = group.terminalEntry
      ? group.entries.findIndex((entry) => entry.id === group.terminalEntry?.id)
      : group.entries.length;
    // Folded dividers lose their place in the turn, so only the latest stays visible.
    const visibleCompactionId = findLastOf(group.entries, timelineEntryIsCompaction)?.id;
    for (const [index, entry] of group.entries.entries()) {
      if (entry.id === group.terminalEntry?.id) {
        continue;
      }
      const isCompaction = timelineEntryIsCompaction(entry);
      const isFoldableTrailingActivity =
        entry.kind === 'work' &&
        entry.entry.toolLifecycleStatus !== 'inProgress' &&
        !workEntryDisplayIndicatesToolFailure(entry.entry);
      if (!isCompaction && index > terminalEntryIndex && !isFoldableTrailingActivity) {
        continue;
      }
      if (
        entry.id === visibleCompactionId ||
        timelineEntryIsPersistentResourceCard(entry) ||
        input.liveSubagentEntryIds.has(entry.id) ||
        input.retainedAssistantReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (entry.kind === 'work' && entry.entry.itemType === 'notification') continue;
      if (entry.kind === 'work' && entry.entry.questionAnswer !== undefined) continue;
      hiddenEntryIds.add(entry.id);
    }
    if (hiddenEntryIds.size === 0) {
      continue;
    }
    const hidesNonCompactionWork = (entries: ReadonlyArray<TimelineEntry>) =>
      entries.some((entry) => hiddenEntryIds.has(entry.id) && !timelineEntryIsCompaction(entry));
    if (!hidesNonCompactionWork(group.entries)) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = lastOf(group.entries);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const isLatestInterruptedTurn =
      input.latestRun?.runId === runId && input.latestRun.status === 'interrupted';
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last. A subagent card after it was
    // spawned by background work once the turn settled, so it adds no turn time.
    const lateSubagentIds = new Set(
      group.entries.flatMap((entry, index) =>
        index > terminalEntryIndex &&
        entry.kind === 'event' &&
        entry.projectedItem.item.type === 'subagent'
          ? [entry.id]
          : [],
      ),
    );
    const lastTurnEntry =
      findLastOf(group.entries, (entry) => !lateSubagentIds.has(entry.id)) ?? lastEntry;
    const lastEntryEnd = timelineEntryEnd(lastTurnEntry);
    const elapsedMs =
      input.latestRun?.runId === runId && input.latestRun.startedAt && input.latestRun.completedAt
        ? computeElapsedMs(input.latestRun.startedAt, input.latestRun.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(group.terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ??
              lastEntryEnd,
          );
    const { resolve } = input;
    const duration = elapsedMs !== null ? formatDuration(elapsedMs) : null;
    const label = isLatestInterruptedTurn
      ? duration
        ? resolve('You stopped after {duration}', { duration })
        : resolve('You stopped this response')
      : duration
        ? resolve('Worked for {duration}', { duration })
        : resolve('Worked');

    // The top row keeps the whole turn's time, steers included. Work after a
    // steer folds under its own row below that steer, keyed apart from the run
    // so each segment opens on its own.
    const segmentHiddenIds = (entries: ReadonlyArray<TimelineEntry>) =>
      new Set(entries.flatMap((entry) => (hiddenEntryIds.has(entry.id) ? [entry.id] : [])));
    const firstSegment = group.entries.slice(0, group.steerSegments[0]?.startIndex);
    foldsByAnchorEntryId.set(group.anchorEntryId, {
      runId,
      anchorEntryId: group.anchorEntryId,
      createdAt: group.startBoundary ?? firstEntry.createdAt,
      hiddenEntryIds: segmentHiddenIds(firstSegment),
      entryIds: new Set(firstSegment.map((entry) => entry.id)),
      label,
    });
    for (const [index, { startIndex, steer }] of group.steerSegments.entries()) {
      const entries = group.entries.slice(startIndex, group.steerSegments[index + 1]?.startIndex);
      const anchorEntry = entries[0];
      if (anchorEntry === undefined || !hidesNonCompactionWork(entries)) continue;
      const segmentMs = computeElapsedMs(
        steer.createdAt,
        entries
          .filter((entry) => !lateSubagentIds.has(entry.id))
          .map(timelineEntryEnd)
          .reduce<string | null>(maxIsoTimestamp, null) ?? steer.createdAt,
      );
      foldsByAnchorEntryId.set(anchorEntry.id, {
        runId: `${runId}:steer:${steer.id}`,
        anchorEntryId: anchorEntry.id,
        createdAt: steer.createdAt,
        hiddenEntryIds: segmentHiddenIds(entries),
        entryIds: new Set(entries.map((entry) => entry.id)),
        label:
          segmentMs !== null
            ? resolve('Continued for {duration}', { duration: formatDuration(segmentMs) })
            : resolve('Continued'),
      });
    }
  }
  return foldsByAnchorEntryId;
}

// ---------------------------------------------------------------------------
// Row assembly helpers.
// ---------------------------------------------------------------------------

function attachTrailingToolGroupsToAssistant(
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
function runningSubagentsAtRunTail(entries: ReadonlyArray<TimelineEntry>, runId: RunId): number {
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

// ---------------------------------------------------------------------------
// Input and public derivation.
// ---------------------------------------------------------------------------

export interface MessagesTimelineRowsInput {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  pendingApprovalRequestIds?: ReadonlySet<RuntimeRequestId>;
  latestRun?: TimelineLatestRun | null;
  /** The usage-limited run whose failure row the recovery notice replaces. */
  usageLimitRunId?: RunId | null;
  runningRunId?: RunId | null;
  expandedRunIds?: ReadonlySet<RunId>;
  expandedAttemptIds?: ReadonlySet<RunAttemptId>;
  expandedWorkGroupIds?: ReadonlySet<string>;
  isWorking: boolean;
  /** Native subagent work has no app run; runless entries form the live response. */
  runlessWorkActive?: boolean;
  activeTurnStartedAt?: string | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  supportsConversationRollback: boolean;
  threadStartCheckpointAvailable?: boolean;
  availableRevertTurnCounts?: ReadonlySet<number> | undefined;
  /** Adapter for MemoFlow's rollback source; T3 derives this from its shell. */
  revertTurnCountByUserMessageId?: ReadonlyMap<MessageId, number>;
  toolCallVisibility?: ToolCallVisibility;
  revealedMessageId?: MessageId | null;
}

function timelineRowEntries(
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

function deriveTimelineTurnFolds(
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

const LIVE_ACTIVITY_ROW_ID = 'live-activity-row';
const IDLE_COMPACTING_LABELS: Record<string, string> = {
  onReturn: 'Compacting context',
};
const IDLE_COMPACTION_TITLES: Record<string, string> = {
  onReturn: 'Context compacted on return',
};

interface PendingApprovalWork {
  projectedItem?: ProjectedTurnItem;
}

function pendingApprovalRequestId(entry: PendingApprovalWork): string | null {
  const item = entry.projectedItem?.item;
  return item?.type === 'approval_request' && typeof item['requestId'] === 'string'
    ? item['requestId']
    : null;
}

export function deriveMessagesTimelineRows(
  input: MessagesTimelineRowsInput,
  resolve: MessageResolver = defaultResolver,
): MessagesTimelineRow[] {
  const timelineEntries = timelineRowEntries(input);
  const embeddedResultRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if ((entry.kind === 'html-render' || entry.kind === 'mcp-app') && entry.runId !== null) {
      embeddedResultRunIds.add(entry.runId);
    }
  }
  const isPendingApproval = (entry: WorkLogEntry) => {
    const requestId = pendingApprovalRequestId(entry);
    return requestId !== null && input.pendingApprovalRequestIds?.has(requestId) === true;
  };
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const revertTurnCountByUserMessageId =
    input.supportsConversationRollback && input.revertTurnCountByUserMessageId
      ? input.revertTurnCountByUserMessageId
      : new Map<MessageId, number>();
  const nextRows: MessagesTimelineRow[] = [];
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(timelineEntries);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  const itemizedRunIds = itemizedFailedRunIds(
    timelineEntries,
    failedRunIds,
    input.usageLimitRunId ?? null,
  );
  const liveSubagentEntryIds = liveSubagentCardEntryIds(timelineEntries);
  const retainedAssistantReplyIds = retainedAssistantReplyEntryIds(timelineEntries);
  const supersededFoldsByAnchorEntryId = deriveSupersededAttemptFolds(
    timelineEntries,
    failedRunIds,
    liveSubagentEntryIds,
    retainedAssistantReplyIds,
  );
  const supersededWorkItemIds = new Set(
    [...supersededFoldsByAnchorEntryId.values()].flatMap((fold) => fold.deferredWorkItemIds),
  );
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries: timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  const runlessWorkActive = input.isWorking && input.runlessWorkActive === true;
  const foldsByAnchorEntryId =
    input.toolCallVisibility === 'zen'
      ? new Map<string, TurnFold>()
      : deriveTurnFolds({
          timelineEntries: timelineEntries,
          terminalAssistantMessageIds,
          latestRun: input.latestRun ?? null,
          unfoldedRunIds: new Set([...activeVisualResponseRunIds, ...failedRunIds]),
          runlessWorkActive,
          liveSubagentEntryIds,
          retainedAssistantReplyEntryIds: retainedAssistantReplyIds,
          resolve,
        });
  const timelineEntryById = new Map(timelineEntries.map((entry) => [entry.id, entry]));
  const collapsedEntryIds = new Set<string>();
  const collapsedFoldMemberIds = new Set<string>();
  for (const fold of foldsByAnchorEntryId.values()) {
    if (!input.expandedRunIds?.has(fold.runId)) {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedEntryIds.add(entryId);
      }
      for (const entryId of fold.entryIds) {
        collapsedFoldMemberIds.add(entryId);
      }
    }
  }
  const collapsedSupersededEntryIds = new Set<string>();
  for (const fold of supersededFoldsByAnchorEntryId.values()) {
    if (!input.expandedAttemptIds?.has(fold.attemptId)) {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedSupersededEntryIds.add(entryId);
      }
    }
  }
  if (input.pendingApprovalRequestIds?.size) {
    for (const entry of timelineEntries) {
      if (entry.kind === 'work' && isPendingApproval(entry.entry)) {
        collapsedEntryIds.delete(entry.id);
        collapsedSupersededEntryIds.delete(entry.id);
      }
    }
  }
  const runIdIsActiveResponse = (runId: RunId | null | undefined) =>
    runId == null ? runlessWorkActive : activeVisualResponseRunIds.has(runId);
  const workEntryIsInActiveRun = (entry: WorkLogEntry) =>
    input.isWorking &&
    entry.toolLifecycleStatus === 'inProgress' &&
    (entry.runId == null ? runlessWorkActive : entry.runId === unsettledRunId);

  const activeTurnHeaderIndex = input.isWorking
    ? lastResponseBoundaryIndex(timelineEntries) + 1
    : timelineEntries.length;

  const activeToolEntries: Array<Extract<TimelineEntry, { kind: 'work' }>> = [];
  if (input.isWorking && (unsettledRunId !== null || runlessWorkActive)) {
    let tailAttemptId: string | null | undefined;
    for (let index = timelineEntries.length - 1; index >= activeTurnHeaderIndex; index -= 1) {
      const entry = timelineEntries[index]!;
      if (
        entry.kind !== 'work' ||
        entry.entry.tone === 'error' ||
        entry.entry.sourceActivityKind === 'runtime.error' ||
        entry.entry.itemType === 'system_notice' ||
        entry.entry.itemType === 'notification' ||
        entry.entry.itemType === 'todo_list' ||
        entry.entry.questionAnswer !== undefined ||
        isPendingApproval(entry.entry) ||
        !runIdIsActiveResponse(entry.entry.runId) ||
        entry.entry.sourceActivityKind === 'context-compaction' ||
        collapsedEntryIds.has(entry.id) ||
        collapsedSupersededEntryIds.has(entry.id) ||
        foldsByAnchorEntryId.has(entry.id) ||
        supersededFoldsByAnchorEntryId.has(entry.id)
      ) {
        break;
      }
      if (tailAttemptId === undefined) {
        tailAttemptId = entry.attempt?.id ?? null;
      } else if ((entry.attempt?.id ?? null) !== tailAttemptId) {
        break;
      }
      activeToolEntries.push(entry);
    }
  }
  activeToolEntries.reverse();
  const visibleActiveToolEntries = activeToolEntries.filter((entry) =>
    workEntryIsVisibleInGroup(entry.entry, true),
  );
  const activeWorkAnchor = activeToolEntries[0];
  const latestVisibleToolEntry = lastOf(visibleActiveToolEntries);
  const latestRunningToolEntry = findLastOf(visibleActiveToolEntries, (entry) =>
    workEntryIsActiveTurnActivity(entry.entry),
  );
  const latestToolKeepsActivityLive =
    latestRunningToolEntry !== undefined ||
    (latestVisibleToolEntry !== undefined &&
      workEntryIndicatesToolSuccess(latestVisibleToolEntry.entry) &&
      !input.pendingApprovalRequestIds?.size);
  const latestToolFailed =
    latestRunningToolEntry === undefined &&
    latestVisibleToolEntry !== undefined &&
    latestVisibleToolEntry.entry.toolLifecycleStatus !== 'declined' &&
    workEntryDisplayIndicatesToolFailure(latestVisibleToolEntry.entry);

  const latestThoughtEntry = findLastOf(
    visibleActiveToolEntries,
    (entry) => entry.entry.itemType === 'reasoning' && (entry.entry.detail?.trim() ?? '') !== '',
  );
  const activeWorkPlacementEntryId = latestVisibleToolEntry?.id;
  const activeWorkRow: Extract<MessagesTimelineRow, { kind: 'work-live' }> | null =
    activeWorkAnchor && latestVisibleToolEntry && !latestToolFailed
      ? (() => {
          const groupId = workGroupId(activeWorkAnchor.id);
          return {
            kind: 'work-live' as const,
            id: latestToolKeepsActivityLive
              ? LIVE_ACTIVITY_ROW_ID
              : `work-live:${activeWorkAnchor.id}`,
            createdAt: activeWorkAnchor.createdAt,
            entry: (latestRunningToolEntry ?? latestVisibleToolEntry).entry,
            groupedEntries: visibleActiveToolEntries.map((entry) => entry.entry),
            groupId,
            expanded: input.expandedWorkGroupIds?.has(groupId) ?? false,
            active: latestToolKeepsActivityLive,
            ...(latestThoughtEntry ? { thought: latestThoughtEntry.entry } : {}),
          };
        })()
      : null;
  const activeWorkEntryIds = new Set(
    activeWorkRow !== null || latestToolFailed ? activeToolEntries.map((entry) => entry.id) : [],
  );
  // A bare `/compact` turn is the compaction itself: one compaction row stands in for its prompt
  // and working indicator, from the moment the turn starts.
  const compactionRuns = new Map<RunId, string | undefined>();
  const compactedRunIds = new Set<RunId>();
  const pendingResumeCompactionAgeByRunId = new Map<RunId, string>();
  const resumeCompactionAgeByEntryId = new Map<string, string>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === 'message' &&
      entry.message.runId !== null &&
      isCompactionCommandMessage(entry.message)
    ) {
      compactionRuns.set(entry.message.runId, idleCompactionOf(entry.message));
    } else if (entry.kind === 'work' && entry.entry.runId) {
      if (timelineEntryIsCompaction(entry)) {
        compactedRunIds.add(entry.entry.runId);
        const age = pendingResumeCompactionAgeByRunId.get(entry.entry.runId);
        if (age !== undefined) {
          resumeCompactionAgeByEntryId.set(entry.id, age);
          pendingResumeCompactionAgeByRunId.delete(entry.entry.runId);
        }
      }
      const age = entry.entry.questionAnswer
        ? claudeResumeCompactionAge(entry.entry.questionAnswer)
        : null;
      if (age !== null) pendingResumeCompactionAgeByRunId.set(entry.entry.runId, age);
    }
  }
  const compactionTitle = (runId: RunId | null | undefined, entryId: string) => {
    if (runId == null) return undefined;
    const reason = compactionRuns.get(runId);
    if (reason !== undefined && reason !== null) return resolve(IDLE_COMPACTION_TITLES[reason]!);
    const age = resumeCompactionAgeByEntryId.get(entryId);
    return age ? resolve('Context compacted after {age}', { age }) : undefined;
  };
  const activeCompactionEntry = timelineEntries.find(
    (entry): entry is Extract<TimelineEntry, { kind: 'work' }> =>
      timelineEntryIsCompaction(entry) &&
      entry.kind === 'work' &&
      workEntryIsInActiveRun(entry.entry),
  );
  const activeRunIsCompaction =
    input.isWorking && unsettledRunId !== null && compactionRuns.has(unsettledRunId);
  // The item can finish before its run settles; only other work should keep activity visible.
  const compactionRunFinished =
    activeRunIsCompaction &&
    unsettledRunId !== null &&
    compactedRunIds.has(unsettledRunId) &&
    activeCompactionEntry === undefined;
  const compactionOnlyRunFinished =
    compactionRunFinished &&
    !timelineEntries.some(
      (entry) =>
        timelineEntryRunId(entry) === unsettledRunId &&
        !timelineEntryIsCompaction(entry) &&
        !(entry.kind === 'message' && isCompactionCommandMessage(entry.message)),
    );
  const runningCompactionRunId =
    activeRunIsCompaction && !compactionRunFinished ? unsettledRunId : null;
  // Compacting on return holds back the message the user just sent, so the working row says why
  // it is waiting. Any other compaction shows only its live divider, never both.
  const compactsOnReturn =
    runningCompactionRunId !== null && compactionRuns.get(runningCompactionRunId) === 'onReturn';
  // The question is answered mid-turn, so the row times this compaction, not the turn.
  const resumeCompactionEntry =
    activeCompactionEntry?.entry.runId != null &&
    resumeCompactionAgeByEntryId.has(activeCompactionEntry.id)
      ? activeCompactionEntry
      : undefined;
  const activeCompactionRunId = compactsOnReturn
    ? runningCompactionRunId
    : (resumeCompactionEntry?.entry.runId ?? null);
  const endedRunId = input.latestRun?.turnEnded === true ? input.latestRun.runId : null;
  const zenAnswerLanded =
    input.toolCallVisibility === 'zen' &&
    endedRunId !== null &&
    findLastIndexOf(timelineEntries, (entry) => timelineEntryRunId(entry) === endedRunId) >=
      activeTurnHeaderIndex;
  const appendWorkingRow = () => {
    if (compactionOnlyRunFinished || zenAnswerLanded) return;
    if (runningCompactionRunId !== null && activeCompactionRunId === null) return;
    nextRows.push({
      kind: 'working',
      id: 'working-indicator-row',
      createdAt:
        (compactsOnReturn ? undefined : resumeCompactionEntry?.entry.createdAt) ??
        input.activeTurnStartedAt ??
        null,
      ...(activeCompactionRunId !== null ? { compacting: true as const } : {}),
    });
  };
  let hasActivityRow = false;
  const hasActiveCompaction =
    activeCompactionEntry !== undefined || (activeRunIsCompaction && !compactionRunFinished);
  const appendActiveWorkRows = () => {
    if (activeWorkRow === null) return;
    nextRows.push(activeWorkRow);
    hasActivityRow ||= activeWorkRow.active;
    if (activeWorkRow.expanded) {
      nextRows.push(
        expandedWorkGroupRow(
          activeWorkRow.groupId,
          activeWorkRow.createdAt,
          activeWorkRow.groupedEntries,
        ),
      );
    }
    nextRows.push(
      ...viewedImagesRows(
        activeWorkRow.groupId,
        activeWorkRow.createdAt,
        activeWorkRow.groupedEntries,
      ),
    );
  };

  for (let index = 0; index < timelineEntries.length; index += 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (input.isWorking && index === activeTurnHeaderIndex) {
      appendWorkingRow();
    }

    if (timelineEntry.id === activeWorkPlacementEntryId) {
      appendActiveWorkRows();
    }

    // A stopped compaction's own divider already says it stopped.
    if (
      timelineEntry.kind === 'event' &&
      (timelineEntry.projectedItem.item.type === 'run_interrupt_request' ||
        (timelineEntry.projectedItem.item.type === 'run_interrupt_result' &&
          timelineEntry.projectedItem.item.runId !== null &&
          timelineEntry.projectedItem.item.runId !== undefined &&
          compactionRuns.has(timelineEntry.projectedItem.item.runId) &&
          compactedRunIds.has(timelineEntry.projectedItem.item.runId)))
    ) {
      continue;
    }

    const turnFold = foldsByAnchorEntryId.get(timelineEntry.id);
    if (turnFold) {
      const deferredWorkItemIds = [...turnFold.entryIds].flatMap((entryId) => {
        const entry = timelineEntryById.get(entryId);
        return entry?.kind === 'work' &&
          entry.entry.projectedItem?.item.deferredWork &&
          !supersededWorkItemIds.has(String(entry.entry.projectedItem.sourceItemId))
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [];
      });
      nextRows.push({
        kind: 'turn-fold',
        id: `turn-fold:${turnFold.runId}`,
        ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
        createdAt: turnFold.createdAt,
        runId: turnFold.runId,
        label: turnFold.label,
        expanded: input.expandedRunIds?.has(turnFold.runId) ?? false,
      });
    }

    if (collapsedEntryIds.has(timelineEntry.id)) {
      continue;
    }

    const supersededFold = supersededFoldsByAnchorEntryId.get(timelineEntry.id);
    if (supersededFold) {
      nextRows.push({
        kind: 'attempt-fold',
        deferredWorkItemIds: supersededFold.deferredWorkItemIds,
        id: `attempt-fold:${supersededFold.attemptId}`,
        createdAt: supersededFold.createdAt,
        runId: supersededFold.runId,
        attemptId: supersededFold.attemptId,
        label: resolve('Superseded attempt'),
        expanded: input.expandedAttemptIds?.has(supersededFold.attemptId) ?? false,
      });
    }

    if (collapsedSupersededEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (activeWorkEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (
      timelineEntry.kind === 'work' &&
      timelineEntry.entry.sourceActivityKind === 'context-compaction'
    ) {
      const active = workEntryIsInActiveRun(timelineEntry.entry);
      if (
        active &&
        activeCompactionRunId !== null &&
        timelineEntry.entry.runId === activeCompactionRunId
      )
        continue;
      const compaction = timelineEntry.entry.structuredPayload;
      const compactionRunId = timelineEntry.entry.runId;
      const title = compactionTitle(compactionRunId, timelineEntry.id);
      const reason = compactionRunId == null ? undefined : compactionRuns.get(compactionRunId);
      const failed = compaction?.type === 'compaction' && compaction.status === 'failed';
      const failure =
        failed && compaction?.type === 'compaction'
          ? compaction.summary?.trim() || undefined
          : undefined;
      const compacted =
        !(active && reason) &&
        compaction?.type === 'compaction' &&
        compaction.status !== 'failed' &&
        compaction.status !== 'cancelled' &&
        compaction.status !== 'interrupted' &&
        !isOrchestrationV2WorkActive(compaction.status);
      nextRows.push({
        kind: 'context-compaction',
        id: timelineEntry.id,
        ...(title ? { title } : {}),
        ...(compacted ? { compacted: true as const } : {}),
        ...(failed ? { failed: true as const } : {}),
        ...(failure ? { failure } : {}),
        createdAt: timelineEntry.createdAt,
        label:
          active && reason ? resolve(IDLE_COMPACTING_LABELS[reason]!) : timelineEntry.entry.label,
        tokenCounts:
          compaction?.type === 'compaction' ? contextCompactionTokenCounts(compaction) : null,
        active,
      });
      continue;
    }

    if (
      timelineEntry.kind === 'work' &&
      timelineEntry.entry.runId != null &&
      compactedRunIds.has(timelineEntry.entry.runId) &&
      timelineEntry.entry.questionAnswer !== undefined &&
      claudeResumeCompactionAge(timelineEntry.entry.questionAnswer) !== null
    ) {
      continue;
    }

    if (timelineEntry.kind === 'work') {
      if (
        isPendingApproval(timelineEntry.entry) ||
        (timelineEntry.entry.runId != null && itemizedRunIds.has(timelineEntry.entry.runId)) ||
        (timelineEntry.entry.itemType === 'error' &&
          timelineEntry.entry.toolLifecycleStatus === 'failed') ||
        timelineEntry.entry.tone === 'error' ||
        timelineEntry.entry.sourceActivityKind === 'runtime.error' ||
        timelineEntry.entry.itemType === 'system_notice' ||
        timelineEntry.entry.itemType === 'notification' ||
        timelineEntry.entry.itemType === 'todo_list' ||
        timelineEntry.entry.questionAnswer !== undefined
      ) {
        nextRows.push({
          kind: 'work',
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          groupedEntries: [timelineEntry.entry],
          isExpandedToolGroup: false,
        });
        continue;
      }
      const groupedEntries = [timelineEntry.entry];
      let cursor = index + 1;
      while (cursor < timelineEntries.length) {
        const nextEntry = timelineEntries[cursor];
        if (
          !nextEntry ||
          nextEntry.kind !== 'work' ||
          nextEntry.entry.sourceActivityKind === 'context-compaction' ||
          (nextEntry.entry.itemType === 'error' &&
            nextEntry.entry.toolLifecycleStatus === 'failed') ||
          nextEntry.entry.tone === 'error' ||
          nextEntry.entry.sourceActivityKind === 'runtime.error' ||
          nextEntry.entry.itemType === 'system_notice' ||
          nextEntry.entry.itemType === 'notification' ||
          nextEntry.entry.itemType === 'todo_list' ||
          nextEntry.entry.questionAnswer !== undefined ||
          isPendingApproval(nextEntry.entry) ||
          activeWorkEntryIds.has(nextEntry.id) ||
          collapsedEntryIds.has(nextEntry.id) ||
          collapsedSupersededEntryIds.has(nextEntry.id) ||
          foldsByAnchorEntryId.has(nextEntry.id) ||
          supersededFoldsByAnchorEntryId.has(nextEntry.id) ||
          (nextEntry.entry.runId ?? null) !== (timelineEntry.entry.runId ?? null) ||
          nextEntry.attempt?.id !== timelineEntry.attempt?.id
        ) {
          break;
        }
        groupedEntries.push(nextEntry.entry);
        cursor += 1;
      }
      const visibleGroupedEntries = groupedEntries.filter((entry) =>
        workEntryIsVisibleInGroup(entry, workEntryIsInActiveRun(entry)),
      );
      if (visibleGroupedEntries.length > 0) {
        const activeInProgressToolEntries = visibleGroupedEntries.filter(workEntryIsInActiveRun);
        if (activeInProgressToolEntries.length > 0) {
          const groupId = workGroupId(timelineEntry.id);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const latestActiveToolEntry = lastOf(activeInProgressToolEntries)!;
          nextRows.push({
            kind: 'work-live',
            id: `work-live:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            entry: latestActiveToolEntry,
            groupedEntries: visibleGroupedEntries,
            groupId,
            expanded,
            active: true,
          });
          hasActivityRow = true;
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        } else if (
          visibleGroupedEntries.length === 1 &&
          workLogEntryIsToolLike(visibleGroupedEntries[0]!)
        ) {
          const singleEntry = visibleGroupedEntries[0]!;
          const displayLabel =
            toolGroupAction(singleEntry) === 'edit'
              ? summarizeToolGroup(visibleGroupedEntries).summary
              : singleToolCallLabel(singleEntry, resolve);
          nextRows.push({
            kind: 'work',
            id: timelineEntry.id,
            createdAt: timelineEntry.createdAt,
            groupedEntries: visibleGroupedEntries,
            isExpandedToolGroup: false,
            ...(displayLabel === undefined ? {} : { displayLabel }),
          });
        } else {
          const groupId = workGroupId(timelineEntry.id);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const summaryKind = toolGroupSummaryKind(visibleGroupedEntries);
          const primarySourceEntry = visibleGroupedEntries.find(
            (entry) => entry.toolSource !== undefined,
          );
          const primarySourceKey = primarySourceEntry?.toolSource?.key;
          const primarySourceIcon = primarySourceKey
            ? (visibleGroupedEntries.find(
                (entry) =>
                  entry.toolSource?.key === primarySourceKey && entry.toolIcon !== undefined,
              )?.toolIcon ?? primarySourceEntry?.toolSource?.icon)
            : undefined;
          const groupToolSurface =
            primarySourceEntry?.toolSurface ??
            findLastOf(visibleGroupedEntries, (entry) => entry.toolSurface !== undefined)
              ?.toolSurface;
          const groupToolIcon =
            primarySourceIcon ??
            findLastOf(visibleGroupedEntries, (entry) => entry.toolIcon !== undefined)?.toolIcon;
          const latestToolEntry = findLastOf(visibleGroupedEntries, workLogEntryIsToolLike);
          const singleEntry =
            visibleGroupedEntries.length === 1 ? (visibleGroupedEntries[0] ?? null) : null;
          nextRows.push({
            kind: 'work-toggle',
            id: `work-toggle:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            runId: timelineEntry.entry.runId ?? null,
            groupId,
            hiddenCount: visibleGroupedEntries.length,
            expanded,
            summary:
              singleEntry !== null && !workLogEntryIsToolLike(singleEntry)
                ? singleEntry.label
                : summarizeToolGroup(visibleGroupedEntries).summary,
            summaryKind,
            ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
            ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
            hasFailure:
              latestToolEntry !== undefined &&
              workEntryDisplayIndicatesToolFailure(latestToolEntry),
          });
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        }
        nextRows.push(
          ...viewedImagesRows(
            workGroupId(timelineEntry.id),
            timelineEntry.createdAt,
            visibleGroupedEntries,
          ),
        );
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === 'proposed-plan') {
      nextRows.push({
        kind: 'proposed-plan',
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (timelineEntry.kind === 'html-render') {
      nextRows.push({
        kind: 'html-render',
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        htmlRender: timelineEntry.htmlRender,
      });
      continue;
    }

    if (timelineEntry.kind === 'sent-message') {
      nextRows.push({
        kind: 'sent-message',
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        text: timelineEntry.text,
      });
      continue;
    }

    if (timelineEntry.kind === 'mcp-app') {
      nextRows.push({
        kind: 'mcp-app',
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        sourceThreadId: timelineEntry.sourceThreadId,
        itemId: timelineEntry.itemId,
        revision: timelineEntry.revision,
        mcpApp: timelineEntry.mcpApp,
      });
      continue;
    }

    if (timelineEntry.kind === 'event') {
      const previous = lastOf(nextRows);
      if (
        timelineEntry.projectedItem.item.type === 'subagent' &&
        previous?.kind === 'event' &&
        previous.projectedItem.item.type === 'subagent' &&
        previous.projectedItem.item.runId === timelineEntry.projectedItem.item.runId &&
        previous.projectedItem.item.providerTurnId ===
          timelineEntry.projectedItem.item.providerTurnId
      ) {
        nextRows[nextRows.length - 1] = {
          ...previous,
          subagents: [
            ...(previous.subagents ?? [previous.projectedItem]),
            timelineEntry.projectedItem,
          ],
        };
        continue;
      }
      nextRows.push({
        kind: 'event',
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        projectedItem: timelineEntry.projectedItem,
      });
      continue;
    }

    const compactionRunId = timelineEntry.message.runId;
    const compactionRun =
      compactionRunId !== null && isCompactionCommandMessage(timelineEntry.message);
    if (compactionRun) {
      if (!compactedRunIds.has(compactionRunId) && compactionRunId !== activeCompactionRunId) {
        const pending = compactionRunId === runningCompactionRunId;
        const reason = compactionRuns.get(compactionRunId);
        nextRows.push({
          kind: 'context-compaction',
          id: `compaction:${compactionRunId}`,
          createdAt: timelineEntry.createdAt,
          label: pending
            ? reason
              ? resolve(IDLE_COMPACTING_LABELS[reason]!)
              : resolve('Compacting context')
            : resolve('Context compaction'),
          tokenCounts: null,
          active: pending,
        });
      }
      continue;
    }

    const assistantResponseStillInProgress =
      timelineEntry.message.role === 'assistant' &&
      runIdIsActiveResponse(timelineEntry.message.runId);

    const showAssistantMeta =
      timelineEntry.message.role === 'assistant' &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      !assistantResponseStillInProgress;

    nextRows.push({
      kind: 'message',
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
      ...(timelineEntry.projectedItem === undefined
        ? {}
        : { projectedItem: timelineEntry.projectedItem }),
      showAssistantMeta,
      suppressEmptyResponse:
        timelineEntry.message.role === 'assistant' &&
        timelineEntry.message.runId != null &&
        embeddedResultRunIds.has(timelineEntry.message.runId),
      showAssistantCopyButton: showAssistantMeta,
      assistantCopyStreaming: timelineEntry.message.streaming || assistantResponseStillInProgress,
      revertTurnCount:
        timelineEntry.message.role === 'user'
          ? revertTurnCountByUserMessageId.get(timelineEntry.message.id)
          : undefined,
    });
  }

  const latestTimelineEntry = lastOf(timelineEntries);
  const replyIsStreaming =
    latestTimelineEntry?.kind === 'message' &&
    latestTimelineEntry.message.role === 'assistant' &&
    latestTimelineEntry.message.streaming;
  const hasWorkingRow = nextRows.some((row) => row.kind === 'working');
  if (input.isWorking && !hasWorkingRow && activeTurnHeaderIndex === timelineEntries.length) {
    appendWorkingRow();
  }
  if (
    input.isWorking &&
    input.latestRun?.turnEnded !== true &&
    !replyIsStreaming &&
    !hasActiveCompaction &&
    !compactionOnlyRunFinished &&
    (latestToolFailed || (!hasActivityRow && !input.pendingApprovalRequestIds?.size))
  ) {
    const failedGroupAnchor = latestToolFailed ? activeWorkAnchor : undefined;
    if (failedGroupAnchor) {
      const groupId = workGroupId(failedGroupAnchor.id);
      const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
      const groupedEntries = visibleActiveToolEntries.map((entry) => entry.entry);
      nextRows.push({
        kind: 'thinking',
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: input.activeTurnStartedAt ?? null,
        groupId,
        expanded,
      });
      if (expanded) {
        nextRows.push(expandedWorkGroupRow(groupId, failedGroupAnchor.createdAt, groupedEntries));
      }
      nextRows.push(...viewedImagesRows(groupId, failedGroupAnchor.createdAt, groupedEntries));
    } else {
      const waitingOn =
        unsettledRunId === null
          ? 0
          : runningSubagentsAtRunTail(input.timelineEntries, unsettledRunId);
      nextRows.push({
        kind: 'thinking',
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: input.activeTurnStartedAt ?? null,
        ...(waitingOn > 0 ? { label: waitingOnSubagentsLabel(waitingOn) } : {}),
      });
    }
  }

  const result = attachTrailingToolGroupsToAssistant(
    attachCreatedThreadSummaries(nextRows, timelineEntries, collapsedFoldMemberIds),
  );
  return result.map((row, index) => {
    if (timelineRowIsWorkLog(row) && timelineRowIsWorkLog(result[index + 1])) {
      return { ...row, continuesWorkLog: true };
    }
    if (!timelineRowIsOwnUserMessage(row)) return row;
    const previous = result[index - 1];
    const groupedWithNext = timelineRowIsOwnUserMessage(result[index + 1]);
    const groupedWithPrevious = timelineRowIsOwnUserMessage(previous);
    const continuesSteer =
      groupedWithPrevious &&
      messageIsSteer(row.message) &&
      previous !== undefined &&
      messageIsSteer(previous.message);
    if (!groupedWithNext && !groupedWithPrevious) return row;
    return { ...row, groupedWithNext, groupedWithPrevious, continuesSteer };
  });
}

function timelineRowIsOwnUserMessage(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: 'message' }> {
  return (
    row?.kind === 'message' &&
    row.message.role === 'user' &&
    resolveUserMessagePresentation(row.message).attribution === null
  );
}

function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === 'work' ||
      row.kind === 'work-toggle' ||
      row.kind === 'work-live' ||
      row.kind === 'thinking')
  );
}

function attachCreatedThreadSummaries(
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

export function timelineTurnFoldRunIdsByEntryId(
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
): ReadonlyMap<string, RunId> {
  const byEntryId = new Map<string, RunId>();
  for (const fold of deriveTimelineTurnFolds(input).values()) {
    for (const entryId of fold.hiddenEntryIds) byEntryId.set(entryId, fold.runId);
  }
  return byEntryId;
}

// ---------------------------------------------------------------------------
// Incremental row caches.
// ---------------------------------------------------------------------------

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a as object);
  const bKeys = Object.keys(b as object);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(b, key)
      ? Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
      : false,
  );
}

function entriesEqual(
  a: ReadonlyArray<unknown> | undefined,
  b: ReadonlyArray<unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((entry, index) => shallowEqual(entry, b[index]));
}

function sameCheckpointSummaries(
  previous: MessagesTimelineRowsInput['turnDiffSummaries'],
  next: MessagesTimelineRowsInput['turnDiffSummaries'],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (const [index, summary] of previous.entries()) {
    if (!shallowEqual(summary, next[index])) return false;
  }
  return true;
}

export interface MessagesTimelineRowsProjection {
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}

function replaceStreamingMessageRows(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection,
): MessagesTimelineRow[] | null {
  const {
    timelineEntries: previousEntries,
    latestRun: previousRun,
    turnDiffSummaries: previousCheckpoints,
    expandedRunIds: previousExpandedRuns,
    expandedAttemptIds: previousExpandedAttempts,
    expandedWorkGroupIds: previousExpandedGroups,
    pendingApprovalRequestIds: previousPendingApprovalRequestIds,
    availableRevertTurnCounts: previousAvailableRevertTurnCounts,
    ...previousContext
  } = previous.input;
  const {
    timelineEntries,
    latestRun,
    turnDiffSummaries,
    expandedRunIds,
    expandedAttemptIds,
    expandedWorkGroupIds,
    pendingApprovalRequestIds,
    availableRevertTurnCounts,
    ...context
  } = input;
  // Shell/checkpoint selectors rebuild summaries per event; compare contents.
  if (
    timelineEntries.length !== previousEntries.length ||
    !shallowEqual(previousContext, context) ||
    !shallowEqual(previousRun, latestRun) ||
    !shallowEqual(previousExpandedRuns, expandedRunIds) ||
    !shallowEqual(previousExpandedAttempts, expandedAttemptIds) ||
    !shallowEqual(previousExpandedGroups, expandedWorkGroupIds) ||
    !shallowEqual(previousPendingApprovalRequestIds, pendingApprovalRequestIds) ||
    !shallowEqual(previousAvailableRevertTurnCounts, availableRevertTurnCounts) ||
    !sameCheckpointSummaries(previousCheckpoints, turnDiffSummaries)
  ) {
    return null;
  }
  const replacements = new Map<ChatMessage, Extract<TimelineEntry, { kind: 'message' }>>();
  const thoughts = new Map<string, WorkLogEntry>();
  const plans = new Map<string, unknown>();
  for (let index = 0; index < timelineEntries.length; index += 1) {
    const entry = timelineEntries[index]!;
    const previousEntry = previousEntries[index]!;
    if (entry === previousEntry) continue;
    if (
      entry.kind !== previousEntry.kind ||
      entry.id !== previousEntry.id ||
      entry.createdAt !== previousEntry.createdAt ||
      entry.attempt !== previousEntry.attempt
    ) {
      return null;
    }
    if (entry.kind === 'work' && previousEntry.kind === 'work') {
      if (!isStreamingThoughtUpdate(previousEntry.entry, entry.entry)) return null;
      thoughts.set(entry.id, entry.entry);
      continue;
    }
    if (entry.kind === 'proposed-plan' && previousEntry.kind === 'proposed-plan') {
      if (!shallowEqual(entry.proposedPlan, previousEntry.proposedPlan)) return null;
      plans.set(entry.id, entry.proposedPlan);
      continue;
    }
    if (entry.kind !== 'message' || previousEntry.kind !== 'message') return null;
    if (
      entry.projectedItem !== previousEntry.projectedItem &&
      (entry.projectedItem === undefined || previousEntry.projectedItem === undefined)
    ) {
      return null;
    }
    if (
      entry.message === previousEntry.message &&
      entry.projectedItem === previousEntry.projectedItem
    )
      continue;
    if (!isStreamingMessageTextUpdate(previousEntry.message, entry.message)) return null;
    replacements.set(previousEntry.message, entry);
  }
  if (replacements.size === 0 && thoughts.size === 0 && plans.size === 0) return previous.rows;
  // Rows settle superseded thinking after tool visibility filtering, which these entries
  // have not seen; the fast path keeps item status, so the row's settled status still holds.
  const patchedThoughts = new Map<WorkLogEntry, WorkLogEntry>();
  const patchThought = (entry: WorkLogEntry) => {
    const thought = thoughts.get(entry.id);
    if (!thought) return entry;
    let patched = patchedThoughts.get(entry);
    if (!patched) {
      patched =
        entry.toolLifecycleStatus === thought.toolLifecycleStatus ||
        entry.toolLifecycleStatus === undefined
          ? thought
          : { ...thought, toolLifecycleStatus: entry.toolLifecycleStatus };
      patchedThoughts.set(entry, patched);
    }
    return patched;
  };
  const patchedGroups = new Map<WorkLogEntry[], WorkLogEntry[]>();
  const patchGroup = (group: WorkLogEntry[]) => {
    if (!group.some((entry) => thoughts.has(entry.id))) return group;
    const patched = patchedGroups.get(group) ?? group.map(patchThought);
    patchedGroups.set(group, patched);
    return patched;
  };
  const patchedLiveThoughtIds = new Set<string>();
  const rows = previous.rows.map((row): MessagesTimelineRow => {
    if (row.kind === 'proposed-plan') {
      const proposedPlan = plans.get(row.id);
      return proposedPlan ? { ...row, proposedPlan } : row;
    }
    if (row.kind === 'work-live') {
      const groupedEntries = patchGroup(row.groupedEntries);
      if (groupedEntries === row.groupedEntries) return row;
      for (const entry of groupedEntries) {
        if (thoughts.has(entry.id)) patchedLiveThoughtIds.add(entry.id);
      }
      return {
        ...row,
        entry: patchThought(row.entry),
        groupedEntries,
        ...(row.thought ? { thought: patchThought(row.thought) } : {}),
      };
    }
    if (row.kind === 'work') {
      const groupedEntries = patchGroup(row.groupedEntries);
      return groupedEntries === row.groupedEntries ? row : { ...row, groupedEntries };
    }
    if (row.kind !== 'message' && row.kind !== 'assistant-meta') return row;
    const entry = replacements.get(row.message);
    return entry
      ? {
          ...row,
          message: entry.message,
          ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        }
      : row;
  });
  // Only a live row holds thinking without deriving a label from its text. Settled
  // groups, folded turns, and work toggles summarize it, so they need the full rebuild.
  for (const id of thoughts.keys()) if (!patchedLiveThoughtIds.has(id)) return null;
  return rows;
}

function isStreamingMessageTextUpdate(previous: ChatMessage, next: ChatMessage): boolean {
  if (previous.id !== next.id || previous.role !== next.role || previous.runId !== next.runId) {
    return false;
  }
  const before = previous as ChatMessage & Record<string, unknown>;
  const after = next as ChatMessage & Record<string, unknown>;
  for (const key of Object.keys(after)) {
    if (key === 'text' || key === 'updatedAt') continue;
    if (!shallowEqual(before[key], after[key])) return false;
  }
  return after.text.startsWith(previous.text) || previous.text.startsWith(after.text);
}

/**
 * Rows read a thought's text only through its blankness (visibility, the live
 * thought line) and through labels that live rows do not store.
 */
function isStreamingThoughtUpdate(previous: WorkLogEntry, next: WorkLogEntry): boolean {
  if (
    previous.itemType !== 'reasoning' ||
    previous.projectedItem === undefined ||
    next.projectedItem === undefined ||
    Boolean(previous.detail?.trim()) !== Boolean(next.detail?.trim())
  ) {
    return false;
  }
  const {
    detail: _before,
    structuredPayload: _beforeItem,
    projectedItem: _beforeRow,
    ...rest
  } = previous;
  const {
    detail: _after,
    structuredPayload: _afterItem,
    projectedItem: _afterRow,
    ...nextRest
  } = next;
  return shallowEqual(rest, nextRest);
}

export function deriveMessagesTimelineRowsWithState(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection | null = null,
  resolve: MessageResolver = defaultResolver,
): MessagesTimelineRowsProjection {
  return {
    input,
    rows:
      (previous === null ? null : replaceStreamingMessageRows(input, previous)) ??
      deriveMessagesTimelineRows(input, resolve),
  };
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow = prevRow && isRowUnchanged(prevRow, row) ? prevRow : row;
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a.kind !== b.kind || a.id !== b.id || a.continuesWorkLog !== b.continuesWorkLog) return false;

  switch (a.kind) {
    case 'working':
      return (
        a.createdAt === (b as typeof a).createdAt && a.compacting === (b as typeof a).compacting
      );
    case 'thinking': {
      const bt = b as typeof a;
      return (
        a.createdAt === bt.createdAt &&
        a.groupId === bt.groupId &&
        a.expanded === bt.expanded &&
        a.label === bt.label
      );
    }
    case 'assistant-meta': {
      const bm = b as typeof a;
      return (
        a.createdAt === bm.createdAt &&
        a.projectedItem === bm.projectedItem &&
        a.message === bm.message &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming
      );
    }
    case 'attempt-fold':
    case 'turn-fold': {
      const bf = b as typeof a;
      const anchors = a.deferredWorkItemIds ?? [];
      const nextAnchors = bf.deferredWorkItemIds ?? [];
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.expanded === bf.expanded &&
        anchors.length === nextAnchors.length &&
        anchors.every((id, index) => id === nextAnchors[index])
      );
    }
    case 'context-compaction': {
      const bc = b as typeof a;
      return (
        a.createdAt === bc.createdAt &&
        a.label === bc.label &&
        a.active === bc.active &&
        a.title === bc.title &&
        a.failed === bc.failed &&
        a.failure === bc.failure
      );
    }
    case 'proposed-plan':
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case 'viewed-images': {
      const bv = b as typeof a;
      return (
        a.createdAt === bv.createdAt &&
        a.images.length === bv.images.length &&
        a.images.every(
          (image, index) =>
            image.path === bv.images[index]?.path && image.pending === bv.images[index]?.pending,
        )
      );
    }

    case 'html-render': {
      const bh = b as typeof a;
      return a.createdAt === bh.createdAt && a.htmlRender === bh.htmlRender;
    }

    case 'sent-message': {
      const bs = b as typeof a;
      return a.createdAt === bs.createdAt && a.text === bs.text;
    }

    case 'mcp-app': {
      const bm = b as typeof a;
      return a.createdAt === bm.createdAt && a.revision === bm.revision && a.mcpApp === bm.mcpApp;
    }

    case 'event': {
      const be = b as typeof a;
      return (
        a.projectedItem === be.projectedItem &&
        a.resourceSummary === be.resourceSummary &&
        entriesEqual(a.subagents, be.subagents)
      );
    }

    case 'work': {
      const bw = b as typeof a;
      return (
        a.isExpandedToolGroup === bw.isExpandedToolGroup &&
        a.displayLabel === bw.displayLabel &&
        entriesEqual(a.groupedEntries, bw.groupedEntries)
      );
    }

    case 'work-live': {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.groupId === bw.groupId &&
        a.expanded === bw.expanded &&
        a.active === bw.active &&
        shallowEqual(a.entry, bw.entry) &&
        entriesEqual(a.groupedEntries, bw.groupedEntries)
      );
    }

    case 'work-toggle': {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.runId === bw.runId &&
        a.groupId === bw.groupId &&
        a.hiddenCount === bw.hiddenCount &&
        a.expanded === bw.expanded &&
        a.summary === bw.summary &&
        a.summaryKind === bw.summaryKind &&
        a.toolSurface === bw.toolSurface &&
        a.toolIcon === bw.toolIcon &&
        a.hasFailure === bw.hasFailure
      );
    }

    case 'message': {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.projectedItem === bm.projectedItem &&
        a.showAssistantMeta === bm.showAssistantMeta &&
        a.suppressEmptyResponse === bm.suppressEmptyResponse &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.revertTurnCount === bm.revertTurnCount &&
        a.groupedWithNext === bm.groupedWithNext &&
        a.groupedWithPrevious === bm.groupedWithPrevious &&
        a.continuesSteer === bm.continuesSteer
      );
    }
  }
}

// Expanded-id sets can be rebuilt during render; comparing them by content keeps
// the render-time state update in useIncrementalTimelineRows from repeating forever.
export function sameRowsInput(
  left: MessagesTimelineRowsInput,
  right: MessagesTimelineRowsInput,
): boolean {
  for (const key of Object.keys(right) as Array<keyof MessagesTimelineRowsInput>) {
    const previous = left[key];
    const next = right[key];
    if (Object.is(previous, next)) continue;
    if (previous instanceof Set && next instanceof Set && shallowEqual([...previous], [...next]))
      continue;
    return false;
  }
  return Object.keys(left).length === Object.keys(right).length;
}
