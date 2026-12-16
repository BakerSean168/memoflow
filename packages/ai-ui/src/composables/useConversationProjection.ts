import {
  LocalAgentActivitySchema,
  sanitizeConversationTitle,
  fallbackConversationTitle,
  AssistantRuntimeMessageViewSchema,
  assistantRuntimeAskUserQuestions,
  type AIRuntimeUsage,
  type AssistantRuntimeChoice,
} from '@memoflow/ai-contracts';
import { unwrap } from '@memoflow/transport-contracts/result';
import type { ThreadFindHistory } from './threadFind';
import { computed, ref, shallowRef, watch, onMounted, onUnmounted } from 'vue';
import { aiUiHost } from '../ai-ui-host';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { getAIErrorMessage } from './error';
import { setItemRunTiming, type ChatRunTiming } from './agentActivity';
import type { AIChatService, ChatItem, ConversationSummary, ChatModelOption } from './types';

import type { UseAIChatSessionOptions } from './useAIChatSession';
const LAST_CONVERSATION_STORAGE_KEY = 'ai:last-conversation-id';
const LIST_LIMIT = 24;
const ARCHIVE_PAGE_SIZE = 100;
const MAX_TRACKED_CONVERSATIONS = 512;
type DeleteConversationId = Parameters<AIChatService['deleteConversation']>[0];
export function useConversationProjection(input: {
  options: UseAIChatSessionOptions;
  abortActiveStream: () => void;
  clearComposerContext: () => void;
  startNewConversation: () => void;
}) {
  const { options, abortActiveStream, clearComposerContext, startNewConversation } = input;
  const { t } = useI18n();
  const chatConversationId = ref('');
  const runtimeChoice = ref<AssistantRuntimeChoice>({ runtimeKind: 'builtin' });
  const historyIncomplete = ref(false);
  const findHistory = shallowRef<ThreadFindHistory>();
  const observedActiveRun = ref(false);
  const identityScope = aiUiHost.useServerStateIdentityScope();
  type Observation = { owner: string; chat: string; run: string; reads: number; deadline: number };
  let observation: Observation | undefined;
  let observationTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingObservation: Promise<void> | undefined;
  let historyGeneration = 0;
  let selectionGeneration = 0;
  function stopObservation() {
    observation = undefined;
    if (observationTimer !== undefined) clearTimeout(observationTimer);
    observationTimer = undefined;
  }
  function invalidateRuntimeHistory() {
    stopObservation();
    historyGeneration++;
    selectionGeneration++;
  }
  // A -> B -> A is a new generation even when the visible selection matches.
  watch(
    [chatConversationId, runtimeChoice, identityScope],
    () => {
      observedActiveRun.value = false;
      findHistory.value = undefined;
      invalidateRuntimeHistory();
    },
    { flush: 'sync' },
  );
  // Profile teardown must not leave the previous owner's transcript on screen.
  watch(
    identityScope,
    () => {
      chatTimeline.value = [];
      historyIncomplete.value = false;
    },
    { flush: 'sync' },
  );
  const chatTimeline = ref<ChatItem[]>([]);
  const conversationTitle = ref('');
  const conversationListLoading = ref(false);
  const conversationList = ref<ConversationSummary[]>([]);
  const archivePage = ref(1);
  const archiveHasMore = ref(false);
  const statusMutations = new Set<string>();
  const titleBusy = ref<Record<string, boolean>>({});
  const manualTitleMutations = new Set<string>();
  const titleRevisions = new Map<string, number>();
  // Only conversations created here qualify. Restoring legacy conversations never spends inference.
  const initialTitles = new Set<string>();
  /**
   * True once a snapshot started after the live stream watermark (stream.ready
   * or reset) has been applied. Deltas after this point are folded in without
   * list refetches; it is the observable "projection is live" boundary.
   */
  const conversationProjectionLive = ref(false);
  let alive = true;
  let listGeneration = 0;
  let mutationRevision = 0;
  const versions = new Map<string, number>();
  const runTimingsByConversation = new Map<
    string,
    {
      byRunId: Map<string, ChatRunTiming>;
      byMessageId: Map<string, ChatRunTiming>;
    }
  >();

  function getConversationTimingBucket(conversationId: string) {
    let bucket = runTimingsByConversation.get(conversationId);
    if (!bucket) {
      if (runTimingsByConversation.size >= 100) {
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
    if (bucket.byRunId.size >= 256 && !bucket.byRunId.has(timing.runId)) {
      const oldest = bucket.byRunId.keys().next().value;
      if (oldest !== undefined) bucket.byRunId.delete(oldest);
    }
    bucket.byRunId.set(timing.runId, timing);
    if (messageId) {
      if (bucket.byMessageId.size >= 256 && !bucket.byMessageId.has(messageId)) {
        const oldest = bucket.byMessageId.keys().next().value;
        if (oldest !== undefined) bucket.byMessageId.delete(oldest);
      }
      bucket.byMessageId.set(messageId, timing);
    }
  }
  const streamController = new AbortController();
  let listRequest: Promise<boolean> | null = null;
  const pendingListChanges = new Map<
    string,
    {
      revision: number;
      resourceVersion?: number;
      item: ConversationSummary | null;
      runtimeKind: 'builtin' | 'local_agent';
    }
  >();

  // A refresh for the new Profile must neither join the old request nor reuse
  // its rows, cursor or optimistic overlays, even across A -> B -> A.
  watch(
    identityScope,
    () => {
      listGeneration++;
      listRequest = null;
      pendingListChanges.clear();
      versions.clear();
      conversationList.value = [];
      archivePage.value = 1;
      archiveHasMore.value = false;
      conversationListLoading.value = false;
    },
    { flush: 'sync' },
  );

  const archiveSearchTitle = ref('');
  const archiveSearchRows = ref<ConversationSummary[]>([]);
  const archiveSearchLoading = ref(false);
  const archiveSearchFailed = ref(false);
  const archiveSearchHasMore = ref(false);
  let archiveSearchGeneration = 0;
  type SearchCursor = { id: string; updatedAt: number };
  type SearchCursors = { builtin?: SearchCursor; native?: SearchCursor };
  const archiveSearchPage = ref(0);
  let searchPages: SearchCursors[] = [{}];
  let searchRequestedPage = 0;
  const searchPageSize = 25;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  function setArchiveSearchTitle(title: string) {
    clearTimeout(searchTimer);
    archiveSearchGeneration++;
    archiveSearchTitle.value = title;
    archiveSearchRows.value = [];
    archiveSearchFailed.value = false;
    archiveSearchHasMore.value = false;
    archiveSearchLoading.value = !!title.trim();
    searchPages = [{}];
    archiveSearchPage.value = searchRequestedPage = 0;
    if (title.trim()) searchTimer = setTimeout(() => void loadArchiveSearch(), 200);
  }
  watch(identityScope, () => setArchiveSearchTitle(''), { flush: 'sync' });
  onUnmounted(() => setArchiveSearchTitle(''));

  function changeArchiveSearchPage(direction: -1 | 1) {
    const page = archiveSearchPage.value + direction;
    if (archiveSearchLoading.value || !searchPages[page]) return;
    if (direction === 1 && !archiveSearchHasMore.value) return;
    void loadArchiveSearch(page);
  }

  async function loadArchiveSearch(pageIndex = searchRequestedPage) {
    const title = archiveSearchTitle.value.trim();
    if (!title) return;
    clearTimeout(searchTimer);
    const generation = ++archiveSearchGeneration;
    searchRequestedPage = pageIndex;
    const cursors = searchPages[pageIndex] ?? {};
    const { builtin, native } = cursors;
    archiveSearchFailed.value = false;
    archiveSearchLoading.value = true;
    try {
      const [result, local] = await Promise.all([
        options.service
          .listConversations({
            pageSize: searchPageSize + 1,
            status: 'Archived',
            archiveTitle: title,
            ...(builtin ? { beforeId: builtin.id, beforeUpdatedAt: builtin.updatedAt } : {}),
          })
          .then(unwrap),
        options.localAgent?.listConversations({
          title,
          limit: searchPageSize + 1,
          before: native,
        }) ?? [],
      ]);
      if (!alive || generation !== archiveSearchGeneration) return;
      if (result.archiveSearch !== true) throw new Error('Archive title search unavailable');
      const merged: ConversationSummary[] = [...result.data, ...local];
      merged.sort(
        (a, b) =>
          Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0) ||
          (a.runtimeKind !== b.runtimeKind
            ? a.runtimeKind === 'local_agent'
              ? -1
              : 1
            : a.id === b.id
              ? 0
              : String(a.id) < String(b.id)
                ? 1
                : -1),
      );
      const page = merged.slice(0, searchPageSize);
      const next = { ...cursors };
      for (const item of page)
        next[item.runtimeKind === 'local_agent' ? 'native' : 'builtin'] = {
          id: String(item.id),
          updatedAt: Number(item.updatedAt ?? 0),
        };
      searchPages.splice(pageIndex + 1);
      searchPages.push(next);
      archiveSearchPage.value = pageIndex;
      archiveSearchRows.value = page;
      archiveSearchHasMore.value = merged.length > searchPageSize;
    } catch {
      if (generation === archiveSearchGeneration) archiveSearchFailed.value = true;
    } finally {
      if (generation === archiveSearchGeneration) archiveSearchLoading.value = false;
    }
  }

  function sortConversations(items: ConversationSummary[]): ConversationSummary[] {
    const sorted = items.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    return [
      ...sorted.filter((item) => item.status !== 'Archived').slice(0, LIST_LIMIT),
      ...sorted.filter((item) => item.status === 'Archived'),
    ];
  }

  function upsertConversation(item: ConversationSummary): void {
    const current = conversationList.value.find((entry) => entry.id === item.id);
    if ((item.version ?? 1) < (current?.version ?? 1)) return;
    if (item.runtimeKind !== 'local_agent') {
      const version = item.resourceVersion;
      if (version !== undefined && version < (versions.get(item.id) ?? 0)) return;
      const pending = pendingListChanges.get(item.id);
      if (pending?.item === null && (version ?? 0) <= (versions.get(item.id) ?? 0)) return;
      if (version !== undefined) versions.set(item.id, version);
    }
    if (chatConversationId.value === item.id) conversationTitle.value = item.name;
    pendingListChanges.set(item.id, {
      revision: ++mutationRevision,
      item,
      resourceVersion: item.runtimeKind === 'local_agent' ? undefined : item.resourceVersion,
      runtimeKind: item.runtimeKind ?? 'builtin',
    });
    conversationList.value = sortConversations([
      ...conversationList.value.filter((current) => current.id !== item.id),
      item,
    ]);
  }

  function markConversationActivity(id: string): void {
    const item = conversationList.value.find((current) => current.id === id);
    if (item)
      conversationList.value = sortConversations(
        conversationList.value.map((current) =>
          current.id === id
            ? {
                ...current,
                updatedAt: Math.max(Number(current.updatedAt ?? 0), Date.now()),
              }
            : current,
        ),
      );
  }

  const refreshOnFocus = () => {
    void loadConversationList(options.service);
  };
  onMounted(() => {
    window.addEventListener('focus', refreshOnFocus);
    if (!options.workspaceRuntime?.streamWorkspaceEvents) return;
    void aiUiHost
      .subscribeWorkspaceEvents(options.workspaceRuntime, {
        signal: streamController.signal,
        onEvent: async (event) => {
          if (streamController.signal.aborted) return;
          if (event.type === 'stream.reset_required') {
            conversationProjectionLive.value = false;
            versions.clear();
            // Pending native mutations survive reset; drop ordering metadata from the old epoch.
            for (const change of pendingListChanges.values()) {
              change.resourceVersion = undefined;
              if (change.item && change.item.runtimeKind !== 'local_agent')
                change.item = { ...change.item, resourceVersion: undefined };
            }
            conversationList.value = conversationList.value.map((item) =>
              item.runtimeKind === 'local_agent' ? item : { ...item, resourceVersion: undefined },
            );
            await loadConversationList(options.service, true, mutationRevision);
            conversationProjectionLive.value = true;
          } else if (event.type === 'stream.ready') {
            conversationProjectionLive.value = false;
            // A discovery request may have read before the stream watermark.
            // Only a snapshot started after ready closes that initial race.
            if (listRequest) await listRequest;
            const beforeCalibration = mutationRevision;
            // Every reconnect snapshot is authoritative for completed mutations
            // before it, including resets requested by a different consumer.
            await loadConversationList(options.service, true, beforeCalibration);
            // Completed mutations now belong to this post-watermark snapshot.
            for (const [id, change] of pendingListChanges) {
              if (change.revision <= beforeCalibration && !statusMutations.has(id))
                pendingListChanges.delete(id);
            }
            versions.clear();
            for (const item of conversationList.value) {
              if (item.runtimeKind !== 'local_agent' && item.resourceVersion !== undefined)
                versions.set(item.id, item.resourceVersion);
            }
            conversationProjectionLive.value = true;
          } else if (event.type === 'conversation.updated') {
            const id = event.data.conversationId;
            if (!versions.has(id) && versions.size >= MAX_TRACKED_CONVERSATIONS) {
              aiUiHost.resetWorkspaceEvents(options.workspaceRuntime!);
              return;
            }
            if (event.resourceVersion <= (versions.get(id) ?? 0)) return;
            if (event.data.conversation) {
              upsertConversation(event.data.conversation);
            } else {
              versions.set(id, event.resourceVersion);
              pendingListChanges.set(id, {
                revision: ++mutationRevision,
                resourceVersion: event.resourceVersion,
                item: null,
                runtimeKind: 'builtin',
              });
              conversationList.value = conversationList.value.filter((item) => item.id !== id);
              if (chatConversationId.value === id) startNewConversation();
              if (lastActiveConversationId.value === id) clearLastActiveConversation();
            }
          }
        },
      })
      .catch(() => {
        /* Explicit refresh remains available after transport or projection loss. */
      });
  });
  onUnmounted(() => {
    alive = false;
    window.removeEventListener('focus', refreshOnFocus);
    streamController.abort();
    listGeneration++;
    invalidateRuntimeHistory();
  });

  const lastActiveConversationId = ref('');
  const lastRuntimeUsage = ref<AIRuntimeUsage | null>(null);
  const hasWorkflowMessages = computed(() =>
    chatTimeline.value.some((item) => item.content.trim().length > 0),
  );
  const hasWorkflowUserMessages = computed(() =>
    chatTimeline.value.some((item) => item.role === 'user' && item.content.trim().length > 0),
  );

  function normalizeChatRole(role: unknown): ChatItem['role'] {
    if (role === 'user' || role === 'User') return 'user';
    return 'assistant';
  }

  function normalizeChatItem(
    item: {
      id?: unknown;
      role?: unknown;
      content?: unknown;
      reasoning?: unknown;
      reasoningTruncated?: unknown;
      createdAt?: unknown;
      attachments?: unknown;
      nativeActivities?: unknown;
      toolActivities?: unknown;
      items?: unknown;
      memoryReceipt?: unknown;
      approvalReceipt?: unknown;
      runOutcome?: unknown;
      runTiming?: unknown;
      localAgentSource?: unknown;
    },
    index: number,
    forFind = false,
  ): ChatItem {
    const attachments = Array.isArray(item.attachments)
      ? item.attachments.flatMap((attachment) => {
          if (!attachment || typeof attachment !== 'object') return [];
          const candidate = attachment as {
            mediaType?: unknown;
            filename?: unknown;
            previewDataUrl?: unknown;
          };
          if (typeof candidate.mediaType !== 'string' || !candidate.mediaType.trim()) return [];
          return [
            {
              mediaType: candidate.mediaType,
              ...(typeof candidate.filename === 'string' && candidate.filename.trim()
                ? { filename: candidate.filename }
                : {}),
              ...(typeof candidate.previewDataUrl === 'string' &&
              candidate.previewDataUrl.startsWith('data:')
                ? { previewDataUrl: candidate.previewDataUrl }
                : {}),
            },
          ];
        })
      : [];
    const memoryReceipt = AssistantRuntimeMessageViewSchema.shape.memoryReceipt.safeParse(
      item.memoryReceipt,
    ).data;
    const approvalReceipt = AssistantRuntimeMessageViewSchema.shape.approvalReceipt.safeParse(
      item.approvalReceipt,
    ).data;
    const runOutcome = AssistantRuntimeMessageViewSchema.shape.runOutcome.safeParse(
      item.runOutcome,
    ).data;
    const dtoRunTiming = AssistantRuntimeMessageViewSchema.shape.runTiming.safeParse(
      item.runTiming,
    ).data;
    const toolActivities = AssistantRuntimeMessageViewSchema.shape.toolActivities.safeParse(
      item.toolActivities,
    ).data;
    const nativeActivities = LocalAgentActivitySchema.array()
      .max(256)
      .safeParse(item.nativeActivities).data;
    // A reloaded turn must keep its item order; `undefined` means legacy history.
    const items = AssistantRuntimeMessageViewSchema.shape.items.safeParse(item.items).data;
    const localAgentSource = AssistantRuntimeMessageViewSchema.shape.localAgentSource.safeParse(
      item.localAgentSource,
    ).data;
    const reasoning = AssistantRuntimeMessageViewSchema.shape.reasoning.safeParse(
      item.reasoning,
    ).data;
    const activities = [...(toolActivities ?? []), ...(nativeActivities ?? [])];
    const normalized: ChatItem = {
      id: item.id ? String(item.id) : `message-${index}`,
      role: normalizeChatRole(item.role),
      content: typeof item.content === 'string' ? item.content : '',
      ...(reasoning?.trim()
        ? { reasoning, reasoningTruncated: item.reasoningTruncated === true }
        : {}),
      ...(typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
        ? { createdAt: item.createdAt }
        : {}),
      ...(attachments.length ? { attachments } : {}),
      nativeActivities,
      localAgentSource,
      toolActivities,
      ...(items?.length
        ? { items: [...items].sort((left, right) => left.ordinal - right.ordinal) }
        : {}),
      ...(memoryReceipt ? { memoryReceipt } : {}),
      ...(approvalReceipt
        ? {
            approvals: [
              {
                ...approvalReceipt,
                conversationId: chatConversationId.value,
                status:
                  approvalReceipt.decision === 'approve'
                    ? ('approved' as const)
                    : ('declined' as const),
              },
            ],
          }
        : {}),
      ...(runOutcome
        ? {
            errorMessage: t(
              `aiAssistant.chatPage.tools.run${
                runOutcome.status === 'failed'
                  ? 'Failed'
                  : runOutcome.status === 'cancelled'
                    ? 'Cancelled'
                    : 'Interrupted'
              }`,
            ),
          }
        : {}),
      status:
        runOutcome?.status === 'cancelled'
          ? 'aborted'
          : runOutcome?.status === 'interrupted'
            ? 'interrupted'
            : runOutcome?.status === 'failed' ||
                activities.some((call) => call.state === 'failed') ||
                items?.some((native) => native.status === 'failed')
              ? 'error'
              : activities.some((call) => call.state === 'running') ||
                  items?.some((native) => native.status === 'running')
                ? 'interrupted'
                : 'success',
    };
    if (normalized.role === 'assistant') {
      const runId = localAgentSource?.runId ?? runOutcome?.runId ?? approvalReceipt?.runId;
      if (dtoRunTiming) {
        const timing: ChatRunTiming = {
          runId: dtoRunTiming.runId,
          startedAt: dtoRunTiming.startedAt ?? null,
          completedAt: dtoRunTiming.completedAt ?? null,
          pausedDurationMs: dtoRunTiming.pausedDurationMs ?? 0,
          terminalObserved: dtoRunTiming.completedAt != null,
        };
        // A search scan must not update the active timeline's timing cache or trigger a repaint.
        if (forFind) return Object.assign(normalized, { runTiming: timing });
        setItemRunTiming(normalized, timing);
        if (chatConversationId.value) {
          recordRunTiming(chatConversationId.value, timing, normalized.id);
        }
      } else if (chatConversationId.value) {
        const bucket = runTimingsByConversation.get(chatConversationId.value);
        const cached =
          (runId ? bucket?.byRunId.get(runId) : undefined) ??
          bucket?.byMessageId.get(normalized.id);
        if (cached) {
          setItemRunTiming(normalized, cached);
        }
      }
    }
    return normalized;
  }

  function updateLastActiveConversation(id: string) {
    lastActiveConversationId.value = id;
    localStorage.setItem(LAST_CONVERSATION_STORAGE_KEY, id);
  }

  function clearLastActiveConversation() {
    lastActiveConversationId.value = '';
    localStorage.removeItem(LAST_CONVERSATION_STORAGE_KEY);
  }

  async function loadConversationList(
    loadService: AIChatService,
    required = false,
    compactRevision?: number,
  ): Promise<void> {
    const success = await requestConversationPage(loadService, archivePage.value, compactRevision);
    if (required && !success) throw new Error('Conversation snapshot unavailable');
  }

  async function requestConversationPage(
    loadService: AIChatService,
    requestedPage: number,
    compactRevision?: number,
  ) {
    const request =
      listRequest ?? performLoadConversationList(loadService, requestedPage, compactRevision);
    listRequest = request;
    const success = await request;
    if (listRequest === request) listRequest = null;
    return success;
  }

  async function performLoadConversationList(
    loadService: AIChatService,
    requestedPage: number,
    compactRevision?: number,
  ) {
    const generation = ++listGeneration;
    const revision = mutationRevision;
    conversationListLoading.value = true;
    try {
      const [builtin, local] = await Promise.allSettled([
        Promise.all([
          loadService
            .listConversations({
              page: 1,
              pageSize: LIST_LIMIT,
              status: 'Active',
            })
            .then(unwrap),
          loadService
            .listConversations({
              page: requestedPage,
              pageSize: ARCHIVE_PAGE_SIZE,
              status: 'Archived',
            })
            .then(unwrap),
        ]).then(([active, archived]) => ({
          data: [...active.data, ...archived.data.filter((item) => item.status === 'Archived')],
          hasMore: archived.total > requestedPage * ARCHIVE_PAGE_SIZE,
        })),
        options.localAgent?.listConversations() ?? Promise.resolve([]),
      ]);
      if (generation !== listGeneration) return false;
      const merged = new Map<string, ConversationSummary>(
        [
          ...(builtin.status === 'fulfilled'
            ? (builtin.value.data ?? [])
            : conversationList.value.filter((item) => item.runtimeKind !== 'local_agent')),
          ...(local.status === 'fulfilled'
            ? local.value
            : conversationList.value.filter((item) => item.runtimeKind === 'local_agent')),
        ].map((item) => [item.id, item]),
      );
      for (const [id, change] of pendingListChanges) {
        if (statusMutations.has(id) && change.item) {
          merged.set(id, change.item);
          continue;
        }
        const authoritative = merged.get(id);
        const sourceSucceeded =
          change.runtimeKind === 'local_agent'
            ? local.status === 'fulfilled'
            : builtin.status === 'fulfilled';
        // Completed mutations from before a fresh stream boundary are now
        // owned by its snapshot, including deletion while we were disconnected.
        if (compactRevision !== undefined && change.revision <= compactRevision && sourceSucceeded)
          continue;
        if (
          sourceSucceeded &&
          change.revision <= revision &&
          (change.item === null
            ? !authoritative
            : authoritative &&
              (authoritative.version ?? 1) >= (change.item.version ?? 1) &&
              (change.runtimeKind === 'local_agent' ||
                (authoritative.runtimeKind !== 'local_agent' &&
                  (authoritative.resourceVersion ?? 0) >= (change.resourceVersion ?? 0))))
        ) {
          pendingListChanges.delete(id);
        } else if (change.item) merged.set(id, change.item);
        else merged.delete(id);
      }
      for (const [id, item] of merged) {
        if (item.runtimeKind === 'local_agent') continue;
        const currentVersion = compactRevision === undefined ? (versions.get(id) ?? 0) : 0;
        if ((item.resourceVersion ?? 0) < currentVersion) {
          const current = conversationList.value.find((value) => value.id === id);
          if (current) merged.set(id, current);
          else merged.delete(id);
        } else if (item.resourceVersion !== undefined) versions.set(id, item.resourceVersion);
      }
      conversationList.value = sortConversations([...merged.values()]);
      if (builtin.status === 'fulfilled') {
        archivePage.value = requestedPage;
        archiveHasMore.value = builtin.value.hasMore;
      }
      const current = conversationList.value.find((item) => item.id === chatConversationId.value);
      if (current) conversationTitle.value = current.name;
      if (builtin.status === 'rejected' || local.status === 'rejected')
        toast.error(t('aiAssistant.dialogs.chat.loadFailed'));

      // This is a paginated discovery list, not proof that a selected thread was deleted.
      return builtin.status === 'fulfilled' && local.status === 'fulfilled';
    } catch (error) {
      toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.loadFailed'));
      return false;
    } finally {
      if (generation === listGeneration) conversationListLoading.value = false;
    }
  }

  function scheduleObservation() {
    if (
      !observation ||
      observation.reads >= 30 ||
      observationTimer !== undefined ||
      Date.now() + 2_000 > observation.deadline
    )
      return;
    const expected = observation;
    observationTimer = setTimeout(() => {
      observationTimer = undefined;
      if (observation === expected && Date.now() <= expected.deadline)
        void refreshObservedHistory().catch(() => undefined);
    }, 2_000);
  }
  function refreshObservedHistory(): Promise<void> {
    if (pendingObservation) return pendingObservation;
    const expected = observation;
    if (!expected) return refreshRuntimeHistory(chatConversationId.value);
    if (observationTimer !== undefined) clearTimeout(observationTimer);
    observationTimer = undefined;
    expected.reads++;
    const read = refreshRuntimeHistory(expected.chat, undefined, expected).finally(() => {
      if (pendingObservation === read) pendingObservation = undefined;
      if (observation === expected) scheduleObservation();
    });
    pendingObservation = read;
    return read;
  }

  async function refreshRuntimeHistory(
    conversationId: string,
    refreshOptions?: { preserveAcceptedDecision?: boolean },
    expected?: Observation,
  ): Promise<void> {
    if (!conversationId) return;
    const generation = ++historyGeneration;
    const kind = runtimeChoice.value.runtimeKind;
    const owner = identityScope();
    const stillCurrent = () =>
      generation === historyGeneration &&
      owner === identityScope() &&
      kind === runtimeChoice.value.runtimeKind &&
      chatConversationId.value === conversationId &&
      (!expected || observation === expected);
    if (!expected && observationTimer !== undefined) {
      clearTimeout(observationTimer);
      observationTimer = undefined;
    }
    if (!expected && pendingObservation) {
      await pendingObservation.catch(() => undefined);
      if (!stillCurrent()) return;
    }
    const history =
      kind === 'local_agent'
        ? await options.runtime.listMessages(conversationId, kind)
        : await options.runtime.listMessages(conversationId);
    if (!stillCurrent() || history.conversationId !== conversationId) return;
    // Ask-user suspensions live in BYOA's durable run store rather than
    // ordinary text history. Restore them even if the turn never wrote a text
    // message before pausing, so a reload does not strand the pending answer.
    // Pending approvals are a separate runtime projection. A transient failure
    // must not discard successfully loaded canonical conversation history.
    const pendingAskUser = await options.runtime
      .listAskUserSuspensions(conversationId, kind)
      .catch(() => null);
    if (!stillCurrent()) return;
    // A user-approved tool decision must stay settled if its follow-up
    // suspension reconciliation fails. An initial reload, however, should
    // still recover canonical text history even without pending metadata.
    if (pendingAskUser === null && refreshOptions?.preserveAcceptedDecision) {
      historyIncomplete.value = true;
      throw new Error('Pending approval state unavailable');
    }
    historyIncomplete.value = Boolean(history.incomplete || pendingAskUser === null);
    const activeRunId = kind === 'local_agent' ? history.activeRunId : undefined;
    observedActiveRun.value = Boolean(activeRunId);
    if (expected) {
      if (activeRunId !== expected.run) {
        stopObservation();
        // This same-scope history read observed a different run. Retire the
        // old observer, but never grant another budget for a run change.
        if (activeRunId) {
          observation = { ...expected, run: activeRunId };
          scheduleObservation();
        }
      }
    } else if (activeRunId && owner && options.surface === 'desktop') {
      if (observation?.run !== activeRunId) {
        stopObservation();
        observation = {
          owner,
          chat: conversationId,
          run: activeRunId,
          reads: 0,
          deadline: Date.now() + 60_000,
        };
      }
      scheduleObservation();
    } else stopObservation();
    const timeline = history.messages.map((message, index) => {
      const item = normalizeChatItem(message, index);
      if (
        activeRunId &&
        message.role === 'assistant' &&
        message.localAgentSource?.runId === activeRunId &&
        !message.runOutcome
      ) {
        item.status = 'generating';
      }
      return item;
    });
    for (const suspension of pendingAskUser ?? []) {
      const id = `${suspension.approval ? 'approval' : 'ask-user'}-${suspension.runId}`;
      let item = timeline.find((candidate) => candidate.id === id);
      if (!item) {
        item = {
          id,
          role: 'assistant',
          content: '',
          status: 'success',
          askUserRequests: [],
        };
        timeline.push(item);
      }
      if (suspension.approval) {
        item.approvals ??= [];
        if (!item.approvals.some((approval) => approval.toolCallId === suspension.toolCallId))
          item.approvals.push({
            ...suspension.approval,
            runId: suspension.runId,
            toolCallId: suspension.toolCallId,
            conversationId,
            status: 'pending',
            parked: true,
          });
        continue;
      }
      if (
        !item.askUserRequests?.some((candidate) => candidate.toolCallId === suspension.toolCallId)
      ) {
        const questions = assistantRuntimeAskUserQuestions(suspension);
        const [question] = questions;
        if (!question) continue;
        item.askUserRequests ??= [];
        item.askUserRequests.push({
          toolCallId: suspension.toolCallId,
          runId: suspension.runId,
          questions,
          question: question.question,
          ...(question.options?.length ? { options: question.options } : {}),
          selectionMode: question.selectionMode,
          conversationId,
          status: 'pending',
        });
      }
    }
    // Keep search-only history out of chatTimeline, pending approvals and Agent handoffs.
    const beforeCreatedAt = history.olderBeforeCreatedAt;
    if (kind !== 'local_agent' || beforeCreatedAt === undefined) {
      findHistory.value = undefined;
    } else if (findHistory.value?.beforeCreatedAt !== beforeCreatedAt) {
      const source: ThreadFindHistory = {
        beforeCreatedAt,
        async load(cursor) {
          const current = () => alive && findHistory.value === source && identityScope() === owner;
          if (!current()) throw new Error('Conversation changed');
          const page = await options.runtime.listMessages(conversationId, 'local_agent', cursor);
          if (!current() || page.conversationId !== conversationId)
            throw new Error('Conversation changed');
          return {
            timeline: page.messages.map((message, index) =>
              normalizeChatItem(message, index, true),
            ),
            olderBeforeCreatedAt: page.olderBeforeCreatedAt,
          };
        },
      };
      findHistory.value = source;
    }
    chatTimeline.value = timeline;
  }

  async function refreshRuntimeUsage(conversationId: string): Promise<void> {
    if (runtimeChoice.value.runtimeKind === 'local_agent') {
      lastRuntimeUsage.value = null;
      return;
    }
    try {
      const usage = await options.usageRuntime.get({ conversationId });
      if (chatConversationId.value !== conversationId) return;
      lastRuntimeUsage.value = {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        ...(usage.estimatedCost !== undefined ? { estimatedCost: usage.estimatedCost } : {}),
      };
    } catch {
      // Usage is observability-only: failure must never block chat/history recovery.
      if (chatConversationId.value === conversationId) lastRuntimeUsage.value = null;
    }
  }

  async function selectConversation(
    item: ConversationSummary,
    _loadService: AIChatService,
    syncModel: (key?: string) => void,
    getConversationModelKey: (id?: string) => string,
  ) {
    abortActiveStream();
    clearComposerContext();
    runtimeChoice.value =
      item.runtimeKind === 'local_agent'
        ? {
            runtimeKind: 'local_agent',
            connectionId: item.connectionId,
            modelId: item.modelId,
          }
        : { runtimeKind: 'builtin' };
    chatConversationId.value = item.id;
    conversationTitle.value = item.name || t('aiAssistant.dialogs.chat.defaultConversationName');
    updateLastActiveConversation(String(item.id));
    if (item.runtimeKind !== 'local_agent') syncModel(getConversationModelKey(String(item.id)));

    const selection = selectionGeneration;
    try {
      await Promise.all([
        refreshRuntimeHistory(String(item.id)),
        refreshRuntimeUsage(String(item.id)),
      ]);
      if (selection === selectionGeneration && item.runtimeKind !== 'local_agent')
        options.restoreWorkflowState?.(String(item.id));
    } catch (error) {
      toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.loadFailed'));
    }
  }

  async function renameConversation(id: string, value: string): Promise<boolean> {
    const name = sanitizeConversationTitle(value);
    const before = conversationList.value.find((item) => item.id === id);
    if (!alive || !before || manualTitleMutations.has(id)) return false;
    if (!name) {
      toast.error(t('aiAssistant.dialogs.chat.titleFailed'));
      return false;
    }
    manualTitleMutations.add(id);
    titleRevisions.set(id, (titleRevisions.get(id) ?? 0) + 1);
    initialTitles.delete(id);
    try {
      const item =
        before.runtimeKind === 'local_agent'
          ? await options.localAgent!.renameConversation(id, name, before.version ?? 1)
          : unwrap(
              await options.service.updateConversation(id as DeleteConversationId, {
                name,
                expectedVersion: before.version,
              }),
            );
      if (!alive) return false;
      upsertConversation(item);
      toast.success(t('aiAssistant.dialogs.chat.titleSaved'));
      return true;
    } catch (error) {
      if (alive) {
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.titleFailed'));
        void loadConversationList(options.service);
      }
      return false;
    } finally {
      manualTitleMutations.delete(id);
    }
  }

  async function generateConversationTitle(
    id: string,
    input?: {
      content?: string;
      model?: ChatModelOption | null;
      automatic?: boolean;
    },
  ): Promise<boolean> {
    const before = conversationList.value.find((item) => item.id === id);
    if (!alive || !before || titleBusy.value[id] || manualTitleMutations.has(id)) return false;
    if (input?.automatic && (!initialTitles.delete(id) || (before.version ?? 1) !== 1))
      return false;
    const revision = titleRevisions.get(id) ?? 0;
    titleBusy.value = { ...titleBusy.value, [id]: true };
    try {
      const kind = before.runtimeKind === 'local_agent' ? 'local_agent' : 'builtin';
      const content =
        input?.content ??
        (await options.runtime.listMessages(id, kind)).messages.find(
          (item) => item.role === 'user' && item.content.trim(),
        )?.content;
      if (!alive || revision !== (titleRevisions.get(id) ?? 0)) return false;
      const text = content?.trim().slice(0, 2000) ?? '';
      if (!fallbackConversationTitle(text))
        throw new Error(t('aiAssistant.dialogs.chat.titleNoMessage'));
      const model = input?.model;
      const item =
        before.runtimeKind === 'local_agent'
          ? await options.localAgent!.renameConversation(
              id,
              fallbackConversationTitle(text),
              before.version ?? 1,
              input?.automatic,
            )
          : unwrap(
              await options.service.updateConversation(id as DeleteConversationId, {
                expectedVersion: before.version,
                generateTitle: {
                  content: text,
                  automatic: Boolean(input?.automatic),
                  ...(model
                    ? {
                        providerId: model.providerId,
                        modelId: model.modelId,
                        agentInstanceId: model.agentInstanceId,
                      }
                    : {}),
                },
              }),
            );
      if (!alive || revision !== (titleRevisions.get(id) ?? 0)) return false;
      upsertConversation(item);
      if (!input?.automatic)
        toast.success(
          t(
            before.runtimeKind === 'local_agent' ||
              ('titleGenerationOutcome' in item && item.titleGenerationOutcome === 'fallback')
              ? 'aiAssistant.dialogs.chat.titleFallback'
              : 'aiAssistant.dialogs.chat.titleGenerated',
          ),
        );
      return true;
    } catch (error) {
      if (alive && !input?.automatic) {
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.titleFailed'));
        void loadConversationList(options.service);
      }
      return false;
    } finally {
      if (alive) {
        const busy = { ...titleBusy.value };
        delete busy[id];
        titleBusy.value = busy;
      }
    }
  }

  /** `silent` 供批量路径使用：逐条失败提示由调用方汇总，避免一批操作刷出多条 toast。 */
  async function setConversationStatus(
    id: string,
    status: 'Active' | 'Archived',
    silent = false,
  ): Promise<boolean> {
    if (!alive || statusMutations.has(id)) return false;
    const before =
      conversationList.value.find((item) => item.id === id) ??
      (status === 'Active' ? archiveSearchRows.value.find((item) => item.id === id) : undefined);
    if (!before || before.status === status) return false;
    const owner = identityScope();
    statusMutations.add(id);
    const optimistic = { ...before, status };
    upsertConversation(optimistic);
    try {
      const item =
        before.runtimeKind === 'local_agent'
          ? await options.localAgent!.setConversationStatus(id, status)
          : unwrap(
              await options.service.updateConversation(id as DeleteConversationId, { status }),
            );
      if (!alive || owner !== identityScope()) return false;
      upsertConversation(item);
      if (status === 'Active')
        archiveSearchRows.value = archiveSearchRows.value.filter((row) => row.id !== id);
      return true;
    } catch (error) {
      if (!alive || owner !== identityScope()) return false;
      upsertConversation(before);
      if (!silent)
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.archiveFailed'));
      return false;
    } finally {
      statusMutations.delete(id);
    }
  }

  async function changeArchivePage(direction: number) {
    const requestedPage = Math.max(1, archivePage.value + direction);
    if (requestedPage === archivePage.value) return;
    // Focus and stream refreshes coalesce. A page change needs its own read
    // after that snapshot, unless a newer request or Profile superseded it.
    const generation = listGeneration;
    if (listRequest) await listRequest;
    if (!alive || generation !== listGeneration) return;
    await requestConversationPage(options.service, requestedPage);
  }

  async function deleteConversation(
    id: string,
    loadService: AIChatService,
    onClearWorkflow: (id: string) => void,
    onClearModel: (id: string) => void,
    silent = false,
  ) {
    try {
      // Delete authoritative BYOA runtime store first. If the legacy shell delete
      // subsequently fails, the still-existing shell/transcript can bootstrap
      // the thread again; the reverse order could leave an invisible orphan.
      const kind =
        conversationList.value.find((item) => item.id === id)?.runtimeKind ??
        (chatConversationId.value === id ? runtimeChoice.value.runtimeKind : 'builtin');
      if (kind === 'local_agent') await options.runtime.deleteConversation(id, kind);
      else {
        await options.runtime.deleteConversation(id);
        unwrap(await loadService.deleteConversation(id as DeleteConversationId));
      }
      onClearWorkflow(id);
      onClearModel(id);
      pendingListChanges.set(id, {
        revision: ++mutationRevision,
        item: null,
        runtimeKind: kind,
      });
      conversationList.value = conversationList.value.filter((item) => item.id !== id);
      if (chatConversationId.value === id) startNewConversation();
      if (lastActiveConversationId.value === id) clearLastActiveConversation();
      if (!silent) toast.success(t('aiAssistant.dialogs.chat.deleted'));
      return true;
    } catch (error) {
      if (!silent)
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.dialogs.chat.deleteFailed'));
      return false;
    }
  }

  async function ensureConversationCreated(
    loadService: AIChatService,
    conversationName: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (chatConversationId.value) {
      if (
        conversationList.value.some(
          (item) => item.id === chatConversationId.value && item.status === 'Archived',
        )
      )
        throw new Error(t('aiAssistant.dialogs.chat.restoreBeforeSending'));
      return chatConversationId.value;
    }
    const choice = runtimeChoice.value;
    if (choice.runtimeKind === 'local_agent') {
      if (!options.localAgent) throw new Error('Local Agents require Desktop');
      const conversation = await options.localAgent.createConversation({
        connectionId: choice.connectionId,
        modelId: choice.modelId,
        name: conversationName,
      });
      upsertConversation(conversation);
      initialTitles.add(conversation.id);
      signal?.throwIfAborted();
      chatConversationId.value = conversation.id;
      conversationTitle.value = conversation.name;
      updateLastActiveConversation(conversation.id);
      return conversation.id;
    }
    const conversation = unwrap(
      await loadService.createConversation({
        name: conversationName,
      }),
    );
    upsertConversation(conversation);
    initialTitles.add(String(conversation.id));
    signal?.throwIfAborted();
    chatConversationId.value = String(conversation.id);
    conversationTitle.value = conversation.name;
    updateLastActiveConversation(String(conversation.id));
    options.onConversationCreated?.(String(conversation.id));
    return String(conversation.id);
  }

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
    loadConversationList,
    refreshRuntimeHistory,
    refreshObservedHistory,
    invalidateRuntimeHistory,
    markConversationActivity,
    syncConversationSummary: upsertConversation,
    refreshRuntimeUsage,
    selectConversation,
    deleteConversation,
    setConversationStatus,
    titleBusy,
    renameConversation,
    generateConversationTitle,
    archivePage,
    archiveHasMore,
    archiveSearch: {
      archiveSearchTitle,
      archiveSearchRows,
      archiveSearchLoading,
      archiveSearchFailed,
      archiveSearchHasMore,
      archiveSearchPage,
      changeArchiveSearchPage,
      setArchiveSearchTitle,
      loadArchiveSearch,
    },
    changeArchivePage,
    ensureConversationCreated,
    normalizeChatItem,
    recordRunTiming,
  };
}
