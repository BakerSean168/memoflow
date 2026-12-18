/**
 * Row model, fold model and derivation input types for the T3 timeline
 * projection.
 *
 * These describe what the timeline renders; the derivation that produces them
 * lives in `messages-timeline-rows.ts`.
 */

import type {
  ChatMessage,
  MessageId,
  ProjectedTurnItem,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TimelineEntry,
  TimelineLatestRun,
  ToolCallVisibility,
  ToolGroupSummaryKind,
  TurnDiffSummary,
  ViewedImage,
  WorkLogEntry,
} from './types';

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

export interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  /** Every entry in the segment, including the cards a fold never hides. */
  entryIds: ReadonlySet<string>;
  label: string;
}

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

export interface MessagesTimelineRowsProjection {
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}
