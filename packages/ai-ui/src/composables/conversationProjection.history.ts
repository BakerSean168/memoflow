import { watch } from 'vue';
import { toast } from 'vue-sonner';
import { assistantRuntimeAskUserQuestions } from '@memoflow/ai-contracts';
import { getAIErrorMessage } from './error';
import type { ThreadFindHistory } from './threadFind';
import type { AIChatService, ChatItem, ConversationSummary } from './types';
import type {
  ConversationProjectionState,
  Observation,
  RawChatItem,
} from './conversationProjection.types';
import {
  OBSERVATION_DEADLINE_MS,
  OBSERVATION_INTERVAL_MS,
  OBSERVATION_MAX_READS,
} from './conversationProjection.types';

/**
 * Runtime history projection for the selected conversation.
 *
 * Owns:
 * - `chatTimeline` (canonical messages + active-run status + parked suspensions),
 * - `historyIncomplete` / `observedActiveRun` / `findHistory`,
 * - the bounded detached-run observer (single-flight, 30 reads / 60s),
 * - usage lookup (`lastRuntimeUsage`).
 *
 * `normalizeChatItem` is injected by the facade so the timeline normalization
 * can stay in its own pure module.
 */
export function createHistoryProjection(
  state: ConversationProjectionState,
  normalizeChatItem: (item: RawChatItem, index: number, forFind?: boolean) => ChatItem,
) {
  function stopObservation() {
    state.observation = undefined;
    if (state.observationTimer !== undefined) clearTimeout(state.observationTimer);
    state.observationTimer = undefined;
  }

  function invalidateRuntimeHistory() {
    stopObservation();
    state.nextHistoryGeneration();
    state.bumpSelectionGeneration();
  }

  // A -> B -> A is a new generation even when the visible selection matches.
  watch(
    [state.chatConversationId, state.runtimeChoice, state.identityScope],
    () => {
      state.observedActiveRun.value = false;
      state.findHistory.value = undefined;
      invalidateRuntimeHistory();
    },
    { flush: 'sync' },
  );
  // Profile teardown must not leave the previous owner's transcript on screen.
  watch(
    state.identityScope,
    () => {
      state.chatTimeline.value = [];
      state.historyIncomplete.value = false;
    },
    { flush: 'sync' },
  );

  function scheduleObservation() {
    if (
      !state.observation ||
      state.observation.reads >= OBSERVATION_MAX_READS ||
      state.observationTimer !== undefined ||
      Date.now() + OBSERVATION_INTERVAL_MS > state.observation.deadline
    )
      return;
    const expected = state.observation;
    state.observationTimer = setTimeout(() => {
      state.observationTimer = undefined;
      if (state.observation === expected && Date.now() <= expected.deadline)
        void refreshObservedHistory().catch(() => undefined);
    }, OBSERVATION_INTERVAL_MS);
  }

  function refreshObservedHistory(): Promise<void> {
    if (state.pendingObservation) return state.pendingObservation;
    const expected = state.observation;
    if (!expected) return refreshRuntimeHistory(state.chatConversationId.value);
    if (state.observationTimer !== undefined) clearTimeout(state.observationTimer);
    state.observationTimer = undefined;
    expected.reads++;
    const read = refreshRuntimeHistory(expected.chat, undefined, expected).finally(() => {
      if (state.pendingObservation === read) state.pendingObservation = undefined;
      if (state.observation === expected) scheduleObservation();
    });
    state.pendingObservation = read;
    return read;
  }

  async function refreshRuntimeHistory(
    conversationId: string,
    refreshOptions?: { preserveAcceptedDecision?: boolean },
    expected?: Observation,
  ): Promise<void> {
    if (!conversationId) return;
    const generation = state.nextHistoryGeneration();
    const kind = state.runtimeChoice.value.runtimeKind;
    const owner = state.identityScope();
    const stillCurrent = () =>
      generation === state.historyGeneration &&
      owner === state.identityScope() &&
      kind === state.runtimeChoice.value.runtimeKind &&
      state.chatConversationId.value === conversationId &&
      (!expected || state.observation === expected);
    if (!expected && state.observationTimer !== undefined) {
      clearTimeout(state.observationTimer);
      state.observationTimer = undefined;
    }
    if (!expected && state.pendingObservation) {
      await state.pendingObservation.catch(() => undefined);
      if (!stillCurrent()) return;
    }
    const history =
      kind === 'local_agent'
        ? await state.options.runtime.listMessages(conversationId, kind)
        : await state.options.runtime.listMessages(conversationId);
    if (!stillCurrent() || history.conversationId !== conversationId) return;
    // Ask-user suspensions live in BYOA's durable run store rather than
    // ordinary text history. Restore them even if the turn never wrote a text
    // message before pausing, so a reload does not strand the pending answer.
    // Pending approvals are a separate runtime projection. A transient failure
    // must not discard successfully loaded canonical conversation history.
    const pendingAskUser = await state.options.runtime
      .listAskUserSuspensions(conversationId, kind)
      .catch(() => null);
    if (!stillCurrent()) return;
    // A user-approved tool decision must stay settled if its follow-up
    // suspension reconciliation fails. An initial reload, however, should
    // still recover canonical text history even without pending metadata.
    if (pendingAskUser === null && refreshOptions?.preserveAcceptedDecision) {
      state.historyIncomplete.value = true;
      throw new Error('Pending approval state unavailable');
    }
    state.historyIncomplete.value = Boolean(history.incomplete || pendingAskUser === null);
    const activeRunId = kind === 'local_agent' ? history.activeRunId : undefined;
    state.observedActiveRun.value = Boolean(activeRunId);
    if (expected) {
      if (activeRunId !== expected.run) {
        stopObservation();
        // This same-scope history read observed a different run. Retire the
        // old observer, but never grant another budget for a run change.
        if (activeRunId) {
          state.observation = { ...expected, run: activeRunId };
          scheduleObservation();
        }
      }
    } else if (activeRunId && owner && state.options.surface === 'desktop') {
      if (state.observation?.run !== activeRunId) {
        stopObservation();
        state.observation = {
          owner,
          chat: conversationId,
          run: activeRunId,
          reads: 0,
          deadline: Date.now() + OBSERVATION_DEADLINE_MS,
        };
      }
      scheduleObservation();
    } else stopObservation();
    const timeline = history.messages.map((message, index) => {
      const item: ChatItem = normalizeChatItem(message, index);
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
      state.findHistory.value = undefined;
    } else if (state.findHistory.value?.beforeCreatedAt !== beforeCreatedAt) {
      const source: ThreadFindHistory = {
        beforeCreatedAt,
        async load(cursor) {
          const current = () =>
            state.alive() && state.findHistory.value === source && state.identityScope() === owner;
          if (!current()) throw new Error('Conversation changed');
          const page = await state.options.runtime.listMessages(
            conversationId,
            'local_agent',
            cursor,
          );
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
      state.findHistory.value = source;
    }
    state.chatTimeline.value = timeline;
  }

  async function refreshRuntimeUsage(conversationId: string): Promise<void> {
    if (state.runtimeChoice.value.runtimeKind === 'local_agent') {
      state.lastRuntimeUsage.value = null;
      return;
    }
    try {
      const usage = await state.options.usageRuntime.get({ conversationId });
      if (state.chatConversationId.value !== conversationId) return;
      state.lastRuntimeUsage.value = {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        ...(usage.estimatedCost !== undefined ? { estimatedCost: usage.estimatedCost } : {}),
      };
    } catch {
      // Usage is observability-only: failure must never block chat/history recovery.
      if (state.chatConversationId.value === conversationId) state.lastRuntimeUsage.value = null;
    }
  }

  async function selectConversation(
    item: ConversationSummary,
    _loadService: AIChatService,
    syncModel: (key?: string) => void,
    getConversationModelKey: (id?: string) => string,
  ) {
    state.abortActiveStream();
    state.clearComposerContext();
    state.runtimeChoice.value =
      item.runtimeKind === 'local_agent'
        ? {
            runtimeKind: 'local_agent',
            connectionId: item.connectionId,
            modelId: item.modelId,
          }
        : { runtimeKind: 'builtin' };
    state.chatConversationId.value = item.id;
    state.conversationTitle.value =
      item.name || state.t('aiAssistant.dialogs.chat.defaultConversationName');
    state.updateLastActiveConversation(String(item.id));
    if (item.runtimeKind !== 'local_agent') syncModel(getConversationModelKey(String(item.id)));

    const selection = state.selectionGeneration;
    try {
      await Promise.all([
        refreshRuntimeHistory(String(item.id)),
        refreshRuntimeUsage(String(item.id)),
      ]);
      if (selection === state.selectionGeneration && item.runtimeKind !== 'local_agent')
        state.options.restoreWorkflowState?.(String(item.id));
    } catch (error) {
      toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.loadFailed'));
    }
  }

  return {
    stopObservation,
    invalidateRuntimeHistory,
    scheduleObservation,
    refreshObservedHistory,
    refreshRuntimeHistory,
    refreshRuntimeUsage,
    selectConversation,
  };
}

export type HistoryProjection = ReturnType<typeof createHistoryProjection>;
