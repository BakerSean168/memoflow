import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AssistantRuntimeChoice, AIRuntimeUsage } from '@memoflow/ai-contracts';
import { useAiUiHost } from '../ai-ui-host';
import { type ChatRunTiming } from './agentActivity';
import type { ChatItem, ConversationSummary } from './types';
import type { UseAIChatSessionOptions } from './useAIChatSession';
import type { ThreadFindHistory } from './threadFind';
import {
  LAST_CONVERSATION_STORAGE_KEY,
  RUN_TIMING_CONVERSATION_LIMIT,
  RUN_TIMING_ENTRY_LIMIT,
  type ArchiveSearchState,
  type ConversationProjectionState,
  type Observation,
  type PendingListChange,
  type RawChatItem,
  type RunTimingBucket,
  type SearchCursors,
} from './conversationProjection.types';
import { createConversationListProjection } from './conversationProjection.list';
import { createArchiveSearchProjection } from './conversationProjection.archiveSearch';
import { normalizeChatItem } from './conversationProjection.timeline';
import { createHistoryProjection } from './conversationProjection.history';
import { createConversationTitlesProjection } from './conversationProjection.titles';
import { createConversationMutationsProjection } from './conversationProjection.mutations';

/**
 * Conversation projection facade for the AI chat surface.
 *
 * Assembles the conversation discovery list, archive title search, runtime
 * history/timeline projection, run-timing cache, usage lookup and the
 * conversation lifecycle mutations from cohesive sibling modules, and returns
 * the same reactive surface (refs, computeds and actions) the single-file
 * implementation exposed.
 *
 * Modules:
 * - `conversationProjection.list.ts`          discovery list, optimistic mutations, archive pagination, workspace events
 * - `conversationProjection.archiveSearch.ts` archived-conversation title search and cursor pagination
 * - `conversationProjection.timeline.ts`      persisted message → `ChatItem` normalization and status derivation
 * - `conversationProjection.history.ts`       runtime history, parked suspensions, in-thread find history, detached-run observer, usage
 * - `conversationProjection.titles.ts`        rename / title generation / lazy conversation creation
 * - `conversationProjection.mutations.ts`     archive-restore optimistic mutation and delete
 * - `conversationProjection.types.ts`         shared state shape, constants and runtime port types
 */
export function useConversationProjection(input: {
  options: UseAIChatSessionOptions;
  abortActiveStream: () => void;
  clearComposerContext: () => void;
  startNewConversation: () => void;
}) {
  const { options } = input;
  const aiHost = useAiUiHost();
  const { t } = useI18n();

  const chatConversationId = ref('');
  const runtimeChoice = ref<AssistantRuntimeChoice>({ runtimeKind: 'builtin' });
  const historyIncomplete = ref(false);
  const findHistory = shallowRef<ThreadFindHistory>();
  const observedActiveRun = ref(false);
  const identityScope = aiHost.useServerStateIdentityScope();
  const chatTimeline = ref<ChatItem[]>([]);
  const conversationTitle = ref('');
  const conversationListLoading = ref(false);
  const conversationList = ref<ConversationSummary[]>([]);
  const archivePage = ref(1);
  const archiveHasMore = ref(false);
  const titleBusy = ref<Record<string, boolean>>({});
  /**
   * True once a snapshot started after the live stream watermark (stream.ready
   * or reset) has been applied. Deltas after this point are folded in without
   * list refetches; it is the observable "projection is live" boundary.
   */
  const conversationProjectionLive = ref(false);
  const lastActiveConversationId = ref('');
  const lastRuntimeUsage = ref<AIRuntimeUsage | null>(null);
  const hasWorkflowMessages = computed(() =>
    chatTimeline.value.some((item) => item.content.trim().length > 0),
  );
  const hasWorkflowUserMessages = computed(() =>
    chatTimeline.value.some((item) => item.role === 'user' && item.content.trim().length > 0),
  );

  let aliveFlag = true;
  const isAlive = () => aliveFlag;

  const versions = new Map<string, number>();
  const statusMutations = new Set<string>();
  const manualTitleMutations = new Set<string>();
  const titleRevisions = new Map<string, number>();
  // Only conversations created here qualify. Restoring legacy conversations never spends inference.
  const initialTitles = new Set<string>();
  const pendingListChanges = new Map<string, PendingListChange>();
  const runTimingsByConversation = new Map<string, RunTimingBucket>();
  const streamController = new AbortController();

  let listGeneration = 0;
  let mutationRevision = 0;
  let historyGeneration = 0;
  let selectionGeneration = 0;

  function updateLastActiveConversation(id: string) {
    lastActiveConversationId.value = id;
    localStorage.setItem(LAST_CONVERSATION_STORAGE_KEY, id);
  }

  function clearLastActiveConversation() {
    lastActiveConversationId.value = '';
    localStorage.removeItem(LAST_CONVERSATION_STORAGE_KEY);
  }

  function getConversationTimingBucket(conversationId: string) {
    let bucket = runTimingsByConversation.get(conversationId);
    if (!bucket) {
      if (runTimingsByConversation.size >= RUN_TIMING_CONVERSATION_LIMIT) {
        const oldest = runTimingsByConversation.keys().next().value;
        if (oldest !== undefined) runTimingsByConversation.delete(oldest);
      }
      bucket = { byRunId: new Map(), byMessageId: new Map() };
      runTimingsByConversation.set(conversationId, bucket);
    }
    return bucket;
  }

  function recordRunTiming(
    conversationId: string,
    timing: ChatRunTiming,
    messageId?: string,
  ): void {
    if (!conversationId || !timing.runId) return;
    const bucket = getConversationTimingBucket(conversationId);
    if (bucket.byRunId.size >= RUN_TIMING_ENTRY_LIMIT && !bucket.byRunId.has(timing.runId)) {
      const oldest = bucket.byRunId.keys().next().value;
      if (oldest !== undefined) bucket.byRunId.delete(oldest);
    }
    bucket.byRunId.set(timing.runId, timing);
    if (messageId) {
      if (bucket.byMessageId.size >= RUN_TIMING_ENTRY_LIMIT && !bucket.byMessageId.has(messageId)) {
        const oldest = bucket.byMessageId.keys().next().value;
        if (oldest !== undefined) bucket.byMessageId.delete(oldest);
      }
      bucket.byMessageId.set(messageId, timing);
    }
  }

  const state: ConversationProjectionState = {
    options,
    identityScope,
    alive: isAlive,
    t,
    chatConversationId,
    runtimeChoice,
    historyIncomplete,
    findHistory,
    observedActiveRun,
    chatTimeline,
    conversationTitle,
    conversationListLoading,
    conversationList,
    conversationProjectionLive,
    lastActiveConversationId,
    lastRuntimeUsage,
    archivePage,
    archiveHasMore,
    hasWorkflowMessages,
    hasWorkflowUserMessages,
    versions,
    get mutationRevision() {
      return mutationRevision;
    },
    nextMutationRevision: () => ++mutationRevision,
    get listRequest() {
      return listRequest;
    },
    set listRequest(value) {
      listRequest = value;
    },
    pendingListChanges,
    get listGeneration() {
      return listGeneration;
    },
    set listGeneration(value: number) {
      listGeneration = value;
    },
    nextListGeneration: () => ++listGeneration,
    statusMutations,
    titleBusy,
    manualTitleMutations,
    titleRevisions,
    initialTitles,
    get historyGeneration() {
      return historyGeneration;
    },
    nextHistoryGeneration: () => ++historyGeneration,
    get selectionGeneration() {
      return selectionGeneration;
    },
    bumpSelectionGeneration: () => {
      selectionGeneration++;
    },
    get observation() {
      return observation;
    },
    set observation(value) {
      observation = value;
    },
    get observationTimer() {
      return observationTimer;
    },
    set observationTimer(value) {
      observationTimer = value;
    },
    get pendingObservation() {
      return pendingObservation;
    },
    set pendingObservation(value) {
      pendingObservation = value;
    },
    runTimingsByConversation,
    getRunTimingBucket: getConversationTimingBucket,
    recordRunTiming,
    streamController,
    abortActiveStream: input.abortActiveStream,
    clearComposerContext: input.clearComposerContext,
    startNewConversation: input.startNewConversation,
    updateLastActiveConversation,
    clearLastActiveConversation,
  };

  let listRequest: Promise<boolean> | null = null;
  let observation: Observation | undefined;
  let observationTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingObservation: Promise<void> | undefined;

  const listProjection = createConversationListProjection(state);

  const archiveSearchTitle = ref('');
  const archiveSearchRows = ref<ConversationSummary[]>([]);
  const archiveSearchLoading = ref(false);
  const archiveSearchFailed = ref(false);
  const archiveSearchHasMore = ref(false);
  const archiveSearchPage = ref(0);
  let archiveSearchGeneration = 0;
  let searchPages: SearchCursors[] = [{}];
  let searchRequestedPage = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const archiveSearchState: ArchiveSearchState = {
    archiveSearchTitle,
    archiveSearchRows,
    archiveSearchLoading,
    archiveSearchFailed,
    archiveSearchHasMore,
    archiveSearchPage,
    get archiveSearchGeneration() {
      return archiveSearchGeneration;
    },
    nextArchiveSearchGeneration: () => ++archiveSearchGeneration,
    get searchPages() {
      return searchPages;
    },
    set searchPages(value) {
      searchPages = value;
    },
    get searchRequestedPage() {
      return searchRequestedPage;
    },
    set searchRequestedPage(value) {
      searchRequestedPage = value;
    },
    get searchTimer() {
      return searchTimer;
    },
    set searchTimer(value) {
      searchTimer = value;
    },
  };
  const archiveSearchProjection = createArchiveSearchProjection(state, archiveSearchState);

  const normalizedItem = (item: RawChatItem, index: number, forFind = false) =>
    normalizeChatItem(state, item, index, forFind);

  const historyProjection = createHistoryProjection(state, normalizedItem);

  const titlesProjection = createConversationTitlesProjection(state, listProjection);
  const mutationsProjection = createConversationMutationsProjection(state, {
    upsertConversation: listProjection.upsertConversation,
    archiveSearchRows: archiveSearchState.archiveSearchRows,
  });

  onMounted(() => {
    window.addEventListener('focus', listProjection.refreshOnFocus);
    listProjection.mountWorkspaceEvents();
  });
  onUnmounted(() => {
    aliveFlag = false;
    window.removeEventListener('focus', listProjection.refreshOnFocus);
    streamController.abort();
    listGeneration++;
    historyProjection.invalidateRuntimeHistory();
    archiveSearchProjection.setArchiveSearchTitle('');
  });

  return {
    runtimeChoice,
    historyIncomplete,
    findHistory,
    observedActiveRun,
    chatConversationId,
    chatTimeline,
    conversationTitle,
    conversationListLoading,
    conversationList,
    conversationProjectionLive,
    lastActiveConversationId,
    lastRuntimeUsage,
    hasWorkflowMessages,
    hasWorkflowUserMessages,
    updateLastActiveConversation,
    clearLastActiveConversation,
    loadConversationList: listProjection.loadConversationList,
    refreshRuntimeHistory: historyProjection.refreshRuntimeHistory,
    refreshObservedHistory: historyProjection.refreshObservedHistory,
    invalidateRuntimeHistory: historyProjection.invalidateRuntimeHistory,
    markConversationActivity: listProjection.markConversationActivity,
    syncConversationSummary: listProjection.upsertConversation,
    refreshRuntimeUsage: historyProjection.refreshRuntimeUsage,
    selectConversation: historyProjection.selectConversation,
    deleteConversation: mutationsProjection.deleteConversation,
    setConversationStatus: mutationsProjection.setConversationStatus,
    titleBusy,
    renameConversation: titlesProjection.renameConversation,
    generateConversationTitle: titlesProjection.generateConversationTitle,
    archivePage,
    archiveHasMore,
    archiveSearch: {
      archiveSearchTitle: archiveSearchState.archiveSearchTitle,
      archiveSearchRows: archiveSearchState.archiveSearchRows,
      archiveSearchLoading: archiveSearchState.archiveSearchLoading,
      archiveSearchFailed: archiveSearchState.archiveSearchFailed,
      archiveSearchHasMore: archiveSearchState.archiveSearchHasMore,
      archiveSearchPage: archiveSearchState.archiveSearchPage,
      changeArchiveSearchPage: archiveSearchProjection.changeArchiveSearchPage,
      setArchiveSearchTitle: archiveSearchProjection.setArchiveSearchTitle,
      loadArchiveSearch: archiveSearchProjection.loadArchiveSearch,
    },
    changeArchivePage: listProjection.changeArchivePage,
    ensureConversationCreated: titlesProjection.ensureConversationCreated,
    normalizeChatItem: normalizedItem,
    recordRunTiming,
  };
}
