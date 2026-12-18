import { onUnmounted, watch } from 'vue';
import { unwrap } from '@memoflow/transport-contracts/result';
import type { ConversationSummary } from './types';
import {
  ARCHIVE_SEARCH_DEBOUNCE_MS,
  ARCHIVE_SEARCH_PAGE_SIZE,
  type ArchiveSearchState,
  type ConversationProjectionState,
  type SearchCursors,
} from './conversationProjection.types';

/**
 * Archived-conversation title search: debounced query, cursor pagination over
 * the merged builtin + native result pages, and page navigation.
 *
 * The search state is created by the facade (refs must exist before the first
 * identityScope watcher fires) and passed in; this module installs the
 * identity-scope reset + unmount cleanup and exposes the actions.
 */
export function createArchiveSearchProjection(
  state: ConversationProjectionState,
  search: ArchiveSearchState,
) {
  function setArchiveSearchTitle(title: string) {
    clearTimeout(search.searchTimer);
    search.nextArchiveSearchGeneration();
    search.archiveSearchTitle.value = title;
    search.archiveSearchRows.value = [];
    search.archiveSearchFailed.value = false;
    search.archiveSearchHasMore.value = false;
    search.archiveSearchLoading.value = !!title.trim();
    search.searchPages = [{}];
    search.archiveSearchPage.value = search.searchRequestedPage = 0;
    if (title.trim())
      search.searchTimer = setTimeout(() => void loadArchiveSearch(), ARCHIVE_SEARCH_DEBOUNCE_MS);
  }
  watch(state.identityScope, () => setArchiveSearchTitle(''), {
    flush: 'sync',
  });
  onUnmounted(() => setArchiveSearchTitle(''));

  function changeArchiveSearchPage(direction: -1 | 1) {
    const page = search.archiveSearchPage.value + direction;
    if (search.archiveSearchLoading.value || !search.searchPages[page]) return;
    if (direction === 1 && !search.archiveSearchHasMore.value) return;
    void loadArchiveSearch(page);
  }

  async function loadArchiveSearch(pageIndex = search.searchRequestedPage) {
    const title = search.archiveSearchTitle.value.trim();
    if (!title) return;
    clearTimeout(search.searchTimer);
    const generation = search.nextArchiveSearchGeneration();
    search.searchRequestedPage = pageIndex;
    const cursors = search.searchPages[pageIndex] ?? {};
    const { builtin, native } = cursors;
    search.archiveSearchFailed.value = false;
    search.archiveSearchLoading.value = true;
    try {
      const [result, local] = await Promise.all([
        state.options.service
          .listConversations({
            pageSize: ARCHIVE_SEARCH_PAGE_SIZE + 1,
            status: 'Archived',
            archiveTitle: title,
            ...(builtin ? { beforeId: builtin.id, beforeUpdatedAt: builtin.updatedAt } : {}),
          })
          .then(unwrap),
        state.options.localAgent?.listConversations({
          title,
          limit: ARCHIVE_SEARCH_PAGE_SIZE + 1,
          before: native,
        }) ?? [],
      ]);
      if (!state.alive() || generation !== search.archiveSearchGeneration) return;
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
      const page = merged.slice(0, ARCHIVE_SEARCH_PAGE_SIZE);
      const next: SearchCursors = { ...cursors };
      for (const item of page)
        next[item.runtimeKind === 'local_agent' ? 'native' : 'builtin'] = {
          id: String(item.id),
          updatedAt: Number(item.updatedAt ?? 0),
        };
      search.searchPages.splice(pageIndex + 1);
      search.searchPages.push(next);
      search.archiveSearchPage.value = pageIndex;
      search.archiveSearchRows.value = page;
      search.archiveSearchHasMore.value = merged.length > ARCHIVE_SEARCH_PAGE_SIZE;
    } catch {
      if (generation === search.archiveSearchGeneration) search.archiveSearchFailed.value = true;
    } finally {
      if (generation === search.archiveSearchGeneration) search.archiveSearchLoading.value = false;
    }
  }

  return {
    setArchiveSearchTitle,
    changeArchiveSearchPage,
    loadArchiveSearch,
  };
}

export type ArchiveSearchProjection = ReturnType<typeof createArchiveSearchProjection>;
