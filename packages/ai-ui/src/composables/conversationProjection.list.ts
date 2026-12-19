import { watch } from 'vue';
import { toast } from 'vue-sonner';
import { unwrap } from '@memoflow/transport-contracts/result';
import { useAiUiHost } from '../ai-ui-host';
import { getAIErrorMessage } from './error';
import type { AIChatService, ConversationSummary } from './types';
import {
  ARCHIVE_PAGE_SIZE,
  LIST_LIMIT,
  MAX_TRACKED_CONVERSATIONS,
  type ConversationProjectionState,
  type PendingListChange,
} from './conversationProjection.types';

/**
 * Projected builtin + native conversation discovery list.
 *
 * Owns the `conversationList` snapshot, its version watermarks, optimistic
 * mutations pending reconciliation, archive pagination and the workspace event
 * subscription that keeps the list live. All reactive refs live on the shared
 * `ConversationProjectionState`; this module only holds the non-reactive
 * counters the facade also needs to invalidate (`listGeneration`,
 * `mutationRevision`, `listRequest`).
 */
export function createConversationListProjection(state: ConversationProjectionState) {
  const aiHost = useAiUiHost();
  function sortConversations(items: ConversationSummary[]): ConversationSummary[] {
    const sorted = items.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    return [
      ...sorted.filter((item) => item.status !== 'Archived').slice(0, LIST_LIMIT),
      ...sorted.filter((item) => item.status === 'Archived'),
    ];
  }

  function upsertConversation(item: ConversationSummary): void {
    const current = state.conversationList.value.find((entry) => entry.id === item.id);
    if ((item.version ?? 1) < (current?.version ?? 1)) return;
    if (item.runtimeKind !== 'local_agent') {
      const version = item.resourceVersion;
      if (version !== undefined && version < (state.versions.get(item.id) ?? 0)) return;
      const pending = state.pendingListChanges.get(item.id);
      if (pending?.item === null && (version ?? 0) <= (state.versions.get(item.id) ?? 0)) return;
      if (version !== undefined) state.versions.set(item.id, version);
    }
    if (state.chatConversationId.value === item.id) state.conversationTitle.value = item.name;
    state.pendingListChanges.set(item.id, {
      revision: state.nextMutationRevision(),
      item,
      resourceVersion: item.runtimeKind === 'local_agent' ? undefined : item.resourceVersion,
      runtimeKind: item.runtimeKind ?? 'builtin',
    });
    state.conversationList.value = sortConversations([
      ...state.conversationList.value.filter((current) => current.id !== item.id),
      item,
    ]);
  }

  function markConversationActivity(id: string): void {
    const item = state.conversationList.value.find((current) => current.id === id);
    if (item)
      state.conversationList.value = sortConversations(
        state.conversationList.value.map((current) =>
          current.id === id
            ? {
                ...current,
                updatedAt: Math.max(Number(current.updatedAt ?? 0), Date.now()),
              }
            : current,
        ),
      );
  }

  async function loadConversationList(
    loadService: AIChatService,
    required = false,
    compactRevision?: number,
  ): Promise<void> {
    const success = await requestConversationPage(
      loadService,
      state.archivePage.value,
      compactRevision,
    );
    if (required && !success) throw new Error('Conversation snapshot unavailable');
  }

  async function requestConversationPage(
    loadService: AIChatService,
    requestedPage: number,
    compactRevision?: number,
  ) {
    const request =
      state.listRequest ?? performLoadConversationList(loadService, requestedPage, compactRevision);
    state.listRequest = request;
    const success = await request;
    if (state.listRequest === request) state.listRequest = null;
    return success;
  }

  async function performLoadConversationList(
    loadService: AIChatService,
    requestedPage: number,
    compactRevision?: number,
  ) {
    const generation = state.nextListGeneration();
    const revision = state.mutationRevision;
    state.conversationListLoading.value = true;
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
        state.options.localAgent?.listConversations() ?? Promise.resolve([]),
      ]);
      if (generation !== state.listGeneration) return false;
      const merged = new Map<string, ConversationSummary>(
        [
          ...(builtin.status === 'fulfilled'
            ? (builtin.value.data ?? [])
            : state.conversationList.value.filter((item) => item.runtimeKind !== 'local_agent')),
          ...(local.status === 'fulfilled'
            ? local.value
            : state.conversationList.value.filter((item) => item.runtimeKind === 'local_agent')),
        ].map((item) => [item.id, item]),
      );
      for (const [id, change] of state.pendingListChanges) {
        if (state.statusMutations.has(id) && change.item) {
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
          state.pendingListChanges.delete(id);
        } else if (change.item) merged.set(id, change.item);
        else merged.delete(id);
      }
      for (const [id, item] of merged) {
        if (item.runtimeKind === 'local_agent') continue;
        const currentVersion = compactRevision === undefined ? (state.versions.get(id) ?? 0) : 0;
        if ((item.resourceVersion ?? 0) < currentVersion) {
          const current = state.conversationList.value.find((value) => value.id === id);
          if (current) merged.set(id, current);
          else merged.delete(id);
        } else if (item.resourceVersion !== undefined) state.versions.set(id, item.resourceVersion);
      }
      state.conversationList.value = sortConversations([...merged.values()]);
      if (builtin.status === 'fulfilled') {
        state.archivePage.value = requestedPage;
        state.archiveHasMore.value = builtin.value.hasMore;
      }
      const current = state.conversationList.value.find(
        (item) => item.id === state.chatConversationId.value,
      );
      if (current) state.conversationTitle.value = current.name;
      if (builtin.status === 'rejected' || local.status === 'rejected')
        toast.error(state.t('aiAssistant.dialogs.chat.loadFailed'));

      // This is a paginated discovery list, not proof that a selected thread was deleted.
      return builtin.status === 'fulfilled' && local.status === 'fulfilled';
    } catch (error) {
      toast.error(getAIErrorMessage(error, state.t, 'aiAssistant.dialogs.chat.loadFailed'));
      return false;
    } finally {
      if (generation === state.listGeneration) state.conversationListLoading.value = false;
    }
  }

  // A refresh for the new Profile must neither join the old request nor reuse
  // its rows, cursor or optimistic overlays, even across A -> B -> A.
  function resetForIdentityScope(): void {
    state.nextListGeneration();
    state.listRequest = null;
    state.pendingListChanges.clear();
    state.versions.clear();
    state.conversationList.value = [];
    state.archivePage.value = 1;
    state.archiveHasMore.value = false;
    state.conversationListLoading.value = false;
  }
  watch(state.identityScope, resetForIdentityScope, { flush: 'sync' });

  async function changeArchivePage(direction: number) {
    const requestedPage = Math.max(1, state.archivePage.value + direction);
    if (requestedPage === state.archivePage.value) return;
    // Focus and stream refreshes coalesce. A page change needs its own read
    // after that snapshot, unless a newer request or Profile superseded it.
    const generation = state.listGeneration;
    if (state.listRequest) await state.listRequest;
    if (!state.alive() || generation !== state.listGeneration) return;
    await requestConversationPage(state.options.service, requestedPage);
  }

  const refreshOnFocus = () => {
    void loadConversationList(state.options.service);
  };
  function mountWorkspaceEvents(): void {
    if (!state.options.workspaceRuntime?.streamWorkspaceEvents) return;
    void aiHost
      .subscribeWorkspaceEvents(state.options.workspaceRuntime, {
        signal: state.streamController.signal,
        onEvent: async (event) => {
          if (state.streamController.signal.aborted) return;
          if (event.type === 'stream.reset_required') {
            state.conversationProjectionLive.value = false;
            state.versions.clear();
            // Pending native mutations survive reset; drop ordering metadata from the old epoch.
            for (const change of state.pendingListChanges.values()) {
              change.resourceVersion = undefined;
              if (change.item && change.item.runtimeKind !== 'local_agent')
                change.item = { ...change.item, resourceVersion: undefined };
            }
            state.conversationList.value = state.conversationList.value.map((item) =>
              item.runtimeKind === 'local_agent' ? item : { ...item, resourceVersion: undefined },
            );
            await loadConversationList(state.options.service, true, state.nextMutationRevision());
            state.conversationProjectionLive.value = true;
          } else if (event.type === 'stream.ready') {
            state.conversationProjectionLive.value = false;
            // A discovery request may have read before the stream watermark.
            // Only a snapshot started after ready closes that initial race.
            if (state.listRequest) await state.listRequest;
            const beforeCalibration = state.mutationRevision;
            // Every reconnect snapshot is authoritative for completed mutations
            // before it, including resets requested by a different consumer.
            await loadConversationList(state.options.service, true, beforeCalibration);
            // Completed mutations now belong to this post-watermark snapshot.
            for (const [id, change] of state.pendingListChanges) {
              if (change.revision <= beforeCalibration && !state.statusMutations.has(id))
                state.pendingListChanges.delete(id);
            }
            state.versions.clear();
            for (const item of state.conversationList.value) {
              if (item.runtimeKind !== 'local_agent' && item.resourceVersion !== undefined)
                state.versions.set(item.id, item.resourceVersion);
            }
            state.conversationProjectionLive.value = true;
          } else if (event.type === 'conversation.updated') {
            const id = event.data.conversationId;
            if (!state.versions.has(id) && state.versions.size >= MAX_TRACKED_CONVERSATIONS) {
              aiHost.resetWorkspaceEvents(state.options.workspaceRuntime!);
              return;
            }
            if (event.resourceVersion <= (state.versions.get(id) ?? 0)) return;
            if (event.data.conversation) {
              upsertConversation(event.data.conversation);
            } else {
              state.versions.set(id, event.resourceVersion);
              state.pendingListChanges.set(id, {
                revision: state.nextMutationRevision(),
                resourceVersion: event.resourceVersion,
                item: null,
                runtimeKind: 'builtin',
              });
              state.conversationList.value = state.conversationList.value.filter(
                (item) => item.id !== id,
              );
              if (state.chatConversationId.value === id) state.startNewConversation();
              if (state.lastActiveConversationId.value === id) state.clearLastActiveConversation();
            }
          }
        },
      })
      .catch(() => {
        /* Explicit refresh remains available after transport or projection loss. */
      });
  }

  return {
    upsertConversation,
    markConversationActivity,
    loadConversationList,
    requestConversationPage,
    changeArchivePage,
    refreshOnFocus,
    mountWorkspaceEvents,
    resetForIdentityScope,
    sortConversations,
  };
}

/** @internal exported for the workspace event subscription in the facade */
export type ConversationListProjection = ReturnType<typeof createConversationListProjection>;

export type { PendingListChange };
