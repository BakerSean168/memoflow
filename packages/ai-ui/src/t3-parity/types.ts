/**
 * T3 Code timeline entry model, reduced to the fields the projection reads.
 *
 * Source: T3 Code `59c38681cac474c9e627559c501ee8d7d59e6ed5`,
 * `apps/web/src/components/chat/MessagesTimeline.logic.ts` and the
 * `session-logic` / `contracts` types it consumes. MemoFlow keeps its own
 * canonical item contract; `chat-items-to-timeline.ts` is the only adapter from
 * `ChatItem` into these types, and the timeline components read the resulting
 * rows.
 */

export type RunId = string;
export type RunAttemptId = string;
export type MessageId = string;
export type RuntimeRequestId = string;
export type ThreadId = string;
export type TurnItemId = string;

export type TimelineInputIntent = 'turn_start' | 'steer' | 'promoted_queued_to_steer';

export interface ChatMessage {
  id: MessageId;
  role: 'user' | 'assistant' | 'system';
  text: string;
  runId: RunId | null;
  createdAt: string;
  updatedAt: string;
  streaming: boolean;
  inputIntent?: TimelineInputIntent;
  /** T3 uses attribution to fold messages sent by another agent. */
  attribution?: unknown | null;
  /** A compaction command is only recognised on a bare, attachment-free prompt. */
  attachments?: readonly unknown[];
}

export type WorkItemType =
  | 'reasoning'
  | 'command_execution'
  | 'file_search'
  | 'web_search'
  | 'file_change'
  | 'mcp_tool_call'
  | 'dynamic_tool'
  | 'system_notice'
  | 'notification'
  | 'todo_list'
  | 'error'
  | 'compaction'
  | (string & {});

export type WorkTone = 'thinking' | 'tool' | 'info' | 'error' | (string & {});

export type ToolLifecycleStatus =
  | 'inProgress'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'declined'
  | (string & {});

export interface ProjectedTurnItem {
  sourceItemId: string;
  item: {
    type: string;
    runId?: RunId | null;
    status?: string;
    phase?: 'commentary' | 'final_answer' | 'partial_answer' | (string & {});
    ordinal?: number;
    completedAt?: string | null;
    parentItemId?: string | null;
    providerTurnId?: string | null;
    subagentId?: string;
    origin?: string;
    retry?: number;
    deferredWork?: { lastOrdinal?: number };
    failure?: { class?: string };
    [key: string]: unknown;
  };
}

export interface AttemptInfo {
  id: RunAttemptId;
  runId: RunId;
  status: 'superseded' | 'running' | 'completed' | (string & {});
  completedAt?: string | null;
}

export interface StructuredPayload {
  type: string;
  status?: string;
  summary?: string;
  toolName?: string;
  input?: unknown;
  title?: string;
  runId?: RunId | null;
  output?: unknown;
  [key: string]: unknown;
}

export interface WorkLogEntry {
  id: string;
  createdAt: string;
  label: string;
  runId?: RunId | null;
  itemType?: WorkItemType;
  tone?: WorkTone;
  toolLifecycleStatus?: ToolLifecycleStatus;
  detail?: string;
  command?: string;
  toolTitle?: string;
  sourceActivityKind?: string;
  questionAnswer?: unknown;
  changedFiles?: readonly string[];
  viewedImagePath?: string;
  structuredPayload?: StructuredPayload | null;
  projectedItem?: ProjectedTurnItem;
  attempt?: AttemptInfo;
  toolSource?: { key: string; icon?: string };
  toolIcon?: string;
  toolSurface?: string;
  toolData?: unknown;
}

interface TimelineEntryBase {
  id: string;
  createdAt: string;
  attempt?: AttemptInfo;
}

export interface MessageTimelineEntry extends TimelineEntryBase {
  kind: 'message';
  message: ChatMessage;
  projectedItem?: ProjectedTurnItem;
}

export interface WorkTimelineEntry extends TimelineEntryBase {
  kind: 'work';
  entry: WorkLogEntry;
}

export interface EventTimelineEntry extends TimelineEntryBase {
  kind: 'event';
  projectedItem: ProjectedTurnItem;
}

export interface ProposedPlanTimelineEntry extends TimelineEntryBase {
  kind: 'proposed-plan';
  proposedPlan: unknown;
}

export interface HtmlRenderTimelineEntry extends TimelineEntryBase {
  kind: 'html-render';
  runId: RunId | null;
  htmlRender: unknown;
}

export interface McpAppTimelineEntry extends TimelineEntryBase {
  kind: 'mcp-app';
  runId: RunId | null;
  sourceThreadId: ThreadId;
  itemId: TurnItemId;
  revision: string;
  mcpApp: unknown;
}

export interface SentMessageTimelineEntry extends TimelineEntryBase {
  kind: 'sent-message';
  runId: RunId | null;
  text: string;
}

export type TimelineEntry =
  | MessageTimelineEntry
  | WorkTimelineEntry
  | EventTimelineEntry
  | ProposedPlanTimelineEntry
  | HtmlRenderTimelineEntry
  | McpAppTimelineEntry
  | SentMessageTimelineEntry;

export type ToolGroupSummaryKind = 'read' | 'search' | 'edit' | 'mixed' | 'tool';

export interface ViewedImage {
  path: string;
  pending?: boolean;
}

export interface TimelineLatestRun {
  runId: RunId;
  status:
    | 'running'
    | 'starting'
    | 'waiting'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | (string & {});
  startedAt: string | null;
  completedAt: string | null;
  turnEnded?: boolean;
}

export interface TurnDiffSummary {
  runId: RunId;
  completedAt: string;
  checkpointTurnCount: number;
  [key: string]: unknown;
}

export type ToolCallVisibility = 'showAll' | 'zen' | 'hideTools' | 'hideReasoning' | (string & {});
