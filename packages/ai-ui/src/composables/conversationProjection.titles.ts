import { toast } from 'vue-sonner';
import { unwrap } from '@memoflow/transport-contracts/result';
import { fallbackConversationTitle, sanitizeConversationTitle } from '@memoflow/ai-contracts';
import { getAIErrorMessage } from './error';
import type { AIChatService, ChatModelOption, ConversationSummary } from './types';
import type { ConversationProjectionState } from './conversationProjection.types';

type DeleteConversationId = Parameters<AIChatService['deleteConversation']>[0];

/**
 * Conversation lifecycle mutations that create or rename rows:
 * rename, title (re)generation and lazily-created conversation bootstrap.
 *
 * All of them funnel through the list module's `upsertConversation` so the
 * optimistic list stays ordered and versioned exactly as before.
 */
export function createConversationTitlesProjection(
  state: ConversationProjectionState,
  deps: {
    upsertConversation: (item: ConversationSummary) => void;
    loadConversationList: (
      loadService: AIChatService,
      required?: boolean,
      compactRevision?: number,
    ) => Promise<void>;
  },
) {
  const { upsertConversation, loadConversationList } = deps;
  async function renameConversation(id: string, value: string): Promise<boolean> {
    const name = sanitizeConversationTitle(value);
    const before = state.conversationList.value.find((item) => item.id === id);
    if (!state.alive() || !before || state.manualTitleMutations.has(id)) return false;
    if (!name) {
      toast.error(state.t('aiAssistant.dialogs.chat.titleFailed'));
      return false;
    }
    state.manualTitleMutations.add(id);
    state.titleRevisions.set(id, (state.titleRevisions.get(id) ?? 0) + 1);
    state.initialTitles.delete(id);
    try {
      const item =
        before.runtimeKind === 'local_agent'
          ? await state.options.localAgent!.renameConversation(id, name, before.version ?? 1)
          : unwrap(
              await state.options.service.updateConversation(id as DeleteConversationId, {
                name,
                expectedVersion: before.version,
              }),
            );
      if (!state.alive()) return false;
      upsertConversation(item);
      toast.success(state.t('aiAssistant.dialogs.chat.titleSaved'));
      return true;
    } catch (error) {
      if (state.alive()) {
        toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.titleFailed'));
        void loadConversationList(state.options.service);
      }
      return false;
    } finally {
      state.manualTitleMutations.delete(id);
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
    const before = state.conversationList.value.find((item) => item.id === id);
    if (
      !state.alive() ||
      !before ||
      state.titleBusy.value[id] ||
      state.manualTitleMutations.has(id)
    )
      return false;
    if (input?.automatic && (!state.initialTitles.delete(id) || (before.version ?? 1) !== 1))
      return false;
    const revision = state.titleRevisions.get(id) ?? 0;
    state.titleBusy.value = { ...state.titleBusy.value, [id]: true };
    try {
      const kind = before.runtimeKind === 'local_agent' ? 'local_agent' : 'builtin';
      const content =
        input?.content ??
        (await state.options.runtime.listMessages(id, kind)).messages.find(
          (item) => item.role === 'user' && item.content.trim(),
        )?.content;
      if (!state.alive() || revision !== (state.titleRevisions.get(id) ?? 0)) return false;
      const text = content?.trim().slice(0, 2000) ?? '';
      if (!fallbackConversationTitle(text))
        throw new Error(state.t('aiAssistant.dialogs.chat.titleNoMessage'));
      const model = input?.model;
      const item =
        before.runtimeKind === 'local_agent'
          ? await state.options.localAgent!.renameConversation(
              id,
              fallbackConversationTitle(text),
              before.version ?? 1,
              input?.automatic,
            )
          : unwrap(
              await state.options.service.updateConversation(id as DeleteConversationId, {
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
      if (!state.alive() || revision !== (state.titleRevisions.get(id) ?? 0)) return false;
      upsertConversation(item);
      if (!input?.automatic)
        toast.success(
          state.t(
            before.runtimeKind === 'local_agent' ||
              ('titleGenerationOutcome' in item && item.titleGenerationOutcome === 'fallback')
              ? 'aiAssistant.dialogs.chat.titleFallback'
              : 'aiAssistant.dialogs.chat.titleGenerated',
          ),
        );
      return true;
    } catch (error) {
      if (state.alive() && !input?.automatic) {
        toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.titleFailed'));
        void loadConversationList(state.options.service);
      }
      return false;
    } finally {
      if (state.alive()) {
        const busy = { ...state.titleBusy.value };
        delete busy[id];
        state.titleBusy.value = busy;
      }
    }
  }

  async function ensureConversationCreated(
    loadService: AIChatService,
    conversationName: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (state.chatConversationId.value) {
      if (
        state.conversationList.value.some(
          (item) => item.id === state.chatConversationId.value && item.status === 'Archived',
        )
      )
        throw new Error(state.t('aiAssistant.dialogs.chat.restoreBeforeSending'));
      return state.chatConversationId.value;
    }
    const choice = state.runtimeChoice.value;
    if (choice.runtimeKind === 'local_agent') {
      if (!state.options.localAgent) throw new Error('Local Agents require Desktop');
      const conversation = await state.options.localAgent.createConversation({
        connectionId: choice.connectionId,
        modelId: choice.modelId,
        name: conversationName,
      });
      upsertConversation(conversation);
      state.initialTitles.add(conversation.id);
      signal?.throwIfAborted();
      state.chatConversationId.value = conversation.id;
      state.conversationTitle.value = conversation.name;
      state.updateLastActiveConversation(conversation.id);
      return conversation.id;
    }
    const conversation = unwrap(
      await loadService.createConversation({
        name: conversationName,
      }),
    );
    upsertConversation(conversation);
    state.initialTitles.add(String(conversation.id));
    signal?.throwIfAborted();
    state.chatConversationId.value = String(conversation.id);
    state.conversationTitle.value = conversation.name;
    state.updateLastActiveConversation(String(conversation.id));
    state.options.onConversationCreated?.(String(conversation.id));
    return String(conversation.id);
  }

  return {
    renameConversation,
    generateConversationTitle,
    ensureConversationCreated,
  };
}

export type ConversationTitlesProjection = ReturnType<typeof createConversationTitlesProjection>;
