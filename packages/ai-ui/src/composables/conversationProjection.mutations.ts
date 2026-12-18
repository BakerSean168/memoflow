import type { Ref } from 'vue';
import { toast } from 'vue-sonner';
import { unwrap } from '@memoflow/transport-contracts/result';
import { getAIErrorMessage } from './error';
import type { AIChatService, ConversationSummary } from './types';
import type { ConversationProjectionState } from './conversationProjection.types';

type DeleteConversationId = Parameters<AIChatService['deleteConversation']>[0];

/**
 * Row-level mutations on existing conversations: archive/restore (with
 * optimistic rollback and identity-scope guard) and delete (native store
 * first, then the legacy shell record).
 */
export function createConversationMutationsProjection(
  state: ConversationProjectionState,
  deps: {
    upsertConversation: (item: ConversationSummary) => void;
    archiveSearchRows: Ref<ConversationSummary[]>;
  },
) {
  const { upsertConversation, archiveSearchRows } = deps;
  /** `silent` 供批量路径使用：逐条失败提示由调用方汇总，避免一批操作刷出多条 toast。 */
  async function setConversationStatus(
    id: string,
    status: 'Active' | 'Archived',
    silent = false,
  ): Promise<boolean> {
    if (!state.alive() || state.statusMutations.has(id)) return false;
    const before =
      state.conversationList.value.find((item) => item.id === id) ??
      (status === 'Active' ? archiveSearchRows.value.find((item) => item.id === id) : undefined);
    if (!before || before.status === status) return false;
    const owner = state.identityScope();
    state.statusMutations.add(id);
    const optimistic = { ...before, status };
    upsertConversation(optimistic);
    try {
      const item =
        before.runtimeKind === 'local_agent'
          ? await state.options.localAgent!.setConversationStatus(id, status)
          : unwrap(
              await state.options.service.updateConversation(id as DeleteConversationId, {
                status,
              }),
            );
      if (!state.alive() || owner !== state.identityScope()) return false;
      upsertConversation(item);
      if (status === 'Active')
        archiveSearchRows.value = archiveSearchRows.value.filter((row) => row.id !== id);
      return true;
    } catch (error) {
      if (!state.alive() || owner !== state.identityScope()) return false;
      upsertConversation(before);
      if (!silent)
        toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.archiveFailed'));
      return false;
    } finally {
      state.statusMutations.delete(id);
    }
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
        state.conversationList.value.find((item) => item.id === id)?.runtimeKind ??
        (state.chatConversationId.value === id ? state.runtimeChoice.value.runtimeKind : 'builtin');
      if (kind === 'local_agent') await state.options.runtime.deleteConversation(id, kind);
      else {
        await state.options.runtime.deleteConversation(id);
        unwrap(await loadService.deleteConversation(id as DeleteConversationId));
      }
      onClearWorkflow(id);
      onClearModel(id);
      state.pendingListChanges.set(id, {
        revision: state.nextMutationRevision(),
        item: null,
        runtimeKind: kind,
      });
      state.conversationList.value = state.conversationList.value.filter((item) => item.id !== id);
      if (state.chatConversationId.value === id) state.startNewConversation();
      if (state.lastActiveConversationId.value === id) state.clearLastActiveConversation();
      if (!silent) toast.success(state.t('aiAssistant.dialogs.chat.deleted'));
      return true;
    } catch (error) {
      if (!silent)
        toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.deleteFailed'));
      return false;
    }
  }

  return {
    setConversationStatus,
    deleteConversation,
  };
}

export type ConversationMutationsProjection = ReturnType<
  typeof createConversationMutationsProjection
>;
