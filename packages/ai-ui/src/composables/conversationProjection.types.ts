import type { Ref, ShallowRef } from 'vue';
import type {
  AssistantRuntimeChoice,
  AIRuntimeUsage,
  AssistantRuntimeMessageView,
} from '@memoflow/ai-contracts';
import type { ThreadFindHistory } from './threadFind';
import type { ChatRunTiming } from './agentActivity';
import type { UseAIChatSessionOptions } from './useAIChatSession';
import type { ChatItem, ConversationSummary } from './types';

/** Storage key and list sizing for the conversation projection. */
export const LAST_CONVERSATION_STORAGE_KEY = 'ai:last-conversation-id';
export const LIST_LIMIT = 24;
export const ARCHIVE_PAGE_SIZE = 100;
export const MAX_TRACKED_CONVERSATIONS = 512;
export const ARCHIVE_SEARCH_PAGE_SIZE = 25;
export const ARCHIVE_SEARCH_DEBOUNCE_MS = 200;

/** Bound of the detached-run observer: one read every 2s, at most 30 reads or 60s. */
export const OBSERVATION_INTERVAL_MS = 2_000;
export const OBSERVATION_DEADLINE_MS = 60_000;
export const OBSERVATION_MAX_READS = 30;
/** Bound of the per-conversation run timing cache (conversations / runs / messages). */
export const RUN_TIMING_CONVERSATION_LIMIT = 100;
export const RUN_TIMING_ENTRY_LIMIT = 256;

export type Observation = {
  owner: string;
  chat: string;
  run: string;
  reads: number;
  deadline: number;
};

export type SearchCursor = { id: string; updatedAt: number };
export type SearchCursors = { builtin?: SearchCursor; native?: SearchCursor };

/** Optimistic list mutation waiting to be reconciled against a list snapshot. */
export type PendingListChange = {
  revision: number;
  resourceVersion?: number;
  item: ConversationSummary | null;
  runtimeKind: 'builtin' | 'local_agent';
};

export type RunTimingBucket = {
  byRunId: Map<string, ChatRunTiming>;
  byMessageId: Map<string, ChatRunTiming>;
};

export type RawChatItem = AssistantRuntimeMessageView;

/**
 * Shared reactive state of the projection. Every module in this slice receives
 * this one record instead of re-creating the refs, so the identity of each ref
 * and computed stays stable across the facade.
 */
export type ConversationProjectionState = {
  options: UseAIChatSessionOptions;
  identityScope: () => string;
  alive: () => boolean;
  t: (key: string) => string;
  chatConversationId: Ref<string>;
  runtimeChoice: Ref<AssistantRuntimeChoice>;
  historyIncomplete: Ref<boolean>;
  findHistory: ShallowRef<ThreadFindHistory | undefined>;
  observedActiveRun: Ref<boolean>;
  chatTimeline: Ref<ChatItem[]>;
  conversationTitle: Ref<string>;
  conversationListLoading: Ref<boolean>;
  conversationList: Ref<ConversationSummary[]>;
  conversationProjectionLive: Ref<boolean>;
  lastActiveConversationId: Ref<string>;
  lastRuntimeUsage: Ref<AIRuntimeUsage | null>;
  archivePage: Ref<number>;
  archiveHasMore: Ref<boolean>;
  hasWorkflowMessages: Ref<boolean>;
  hasWorkflowUserMessages: Ref<boolean>;
  versions: Map<string, number>;
  mutationRevision: number;
  nextMutationRevision: () => number;
  listRequest: Promise<boolean> | null;
  pendingListChanges: Map<string, PendingListChange>;
  listGeneration: number;
  nextListGeneration: () => number;
  statusMutations: Set<string>;
  titleBusy: Ref<Record<string, boolean>>;
  manualTitleMutations: Set<string>;
  titleRevisions: Map<string, number>;
  initialTitles: Set<string>;
  historyGeneration: number;
  nextHistoryGeneration: () => number;
  selectionGeneration: number;
  bumpSelectionGeneration: () => void;
  observation: Observation | undefined;
  observationTimer: ReturnType<typeof setTimeout> | undefined;
  pendingObservation: Promise<void> | undefined;
  runTimingsByConversation: Map<string, RunTimingBucket>;
  getRunTimingBucket: (conversationId: string) => RunTimingBucket;
  recordRunTiming: (conversationId: string, timing: ChatRunTiming, messageId?: string) => void;
  streamController: AbortController;
  abortActiveStream: () => void;
  clearComposerContext: () => void;
  startNewConversation: () => void;
  updateLastActiveConversation: (id: string) => void;
  clearLastActiveConversation: () => void;
};

export type ArchiveSearchState = {
  archiveSearchTitle: Ref<string>;
  archiveSearchRows: Ref<ConversationSummary[]>;
  archiveSearchLoading: Ref<boolean>;
  archiveSearchFailed: Ref<boolean>;
  archiveSearchHasMore: Ref<boolean>;
  archiveSearchPage: Ref<number>;
  archiveSearchGeneration: number;
  nextArchiveSearchGeneration: () => number;
  searchPages: SearchCursors[];
  searchRequestedPage: number;
  searchTimer: ReturnType<typeof setTimeout> | undefined;
};
