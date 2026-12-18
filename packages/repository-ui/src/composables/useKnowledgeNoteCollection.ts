import { getCurrentScope, onScopeDispose, ref, watch } from 'vue';
import type {
  KnowledgeNoteCollectionItem,
  ListKnowledgeNotesReq,
} from '@memoflow/repository-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { useRepositoryUiHost } from '../repository-ui-host';

const revision = ref(0);
export function refreshKnowledgeNoteCollection() {
  revision.value++;
}

export function onKnowledgeCollectionRefresh(refresh: () => void) {
  if (getCurrentScope()) watch(revision, refresh, { flush: 'sync' });
}

export function useKnowledgeNoteCollection() {
  const repositoryHost = useRepositoryUiHost();
  const service = repositoryHost.useStrictInject(
    repositoryHost.REPOSITORY_SERVICE_KEY,
    'RepositoryService',
  );
  const notes = ref<KnowledgeNoteCollectionItem[]>([]);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const complete = ref(true);
  const skippedCount = ref(0);
  const cursor = ref<string>();
  let generation = 0;
  let query: ListKnowledgeNotesReq = {};
  let started = false;
  function cancel() {
    generation++;
    isLoading.value = false;
  }
  async function read(append: boolean) {
    const current = ++generation;
    isLoading.value = true;
    error.value = null;
    try {
      const page = unwrapOrThrowError(
        await service.listKnowledgeNotes({ ...query, ...(append ? { cursor: cursor.value } : {}) }),
      );
      if (current !== generation) return;
      notes.value = append ? [...notes.value, ...page.items] : page.items;
      complete.value = page.complete;
      skippedCount.value = page.skippedCount ?? 0;
      cursor.value = page.cursor;
    } catch (cause) {
      if (current !== generation) return;
      error.value = repositoryHost.translateResultError(cause, (k) => k, {
        fallbackKey: 'common.operationFailed',
      });
    } finally {
      if (current === generation) isLoading.value = false;
    }
  }
  async function load(options: ListKnowledgeNotesReq = {}) {
    started = true;
    query = { ...options, limit: options.limit ?? 24 };
    notes.value = [];
    cursor.value = undefined;
    await read(false);
  }
  async function loadMore() {
    if (cursor.value && !isLoading.value) await read(true);
  }
  watch(revision, () => {
    if (started) void load(query);
  });
  onScopeDispose(cancel);
  return {
    notes,
    isLoading,
    error,
    complete,
    skippedCount,
    cursor,
    load,
    loadMore,
    cancel,
  };
}
