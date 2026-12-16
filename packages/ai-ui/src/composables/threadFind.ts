import { ref, shallowRef, watch } from 'vue';
import { countSegments, type FindDocument } from '../t3-parity/thread-find-selection';
import type { ChatItem } from './types';

export interface ThreadFindEntry {
  readonly rowId: string;
  readonly runId: string | null;
  readonly groupId: string | null;
  readonly texts: readonly string[];
}

export interface ThreadFindHistory {
  readonly beforeCreatedAt: number;
  load(beforeCreatedAt: number): Promise<{ timeline: ChatItem[]; olderBeforeCreatedAt?: number }>;
}

export function threadFindDocuments(
  entries: readonly ThreadFindEntry[],
  query: string,
  beforeCreatedAt?: number,
): FindDocument[] {
  return entries.map(({ rowId, runId, groupId, texts }) => ({
    entryId: rowId,
    runId,
    groupId,
    count: countSegments(texts, query),
    beforeCreatedAt,
  }));
}

// The server stores ordered local messages. Only the renderer knows which
// Markdown segments and localized work labels are visible to this reader.
export function useThreadFindHistory(
  source: () => ThreadFindHistory | undefined,
  query: () => string,
  language: () => string,
  project: (timeline: ChatItem[]) => ThreadFindEntry[],
) {
  const documents = shallowRef<FindDocument[]>([]);
  const loading = ref(false);
  const failed = ref(false);
  const retryKey = ref(0);
  const visiblePage = shallowRef<ChatItem[]>([]);
  let cached: { cursor: number; timeline: ChatItem[] } | undefined;
  let navigation = 0;

  watch(
    [source, query, language, retryKey],
    ([history, needle], _, onCleanup) => {
      navigation++;
      cached = undefined;
      visiblePage.value = [];
      documents.value = [];
      failed.value = false;
      loading.value = Boolean(history && needle);
      if (!history || !needle) return;
      let stale = false;
      const timer = setTimeout(async () => {
        try {
          const pages: FindDocument[][] = [];
          let cursor: number | undefined = history.beforeCreatedAt;
          while (cursor !== undefined) {
            const page = await history.load(cursor);
            if (stale) return;
            const next = page.olderBeforeCreatedAt;
            if (next !== undefined && next >= cursor)
              throw new Error('History cursor did not advance');
            const matches = threadFindDocuments(project(page.timeline), needle, cursor).filter(
              (doc) => doc.count > 0,
            );
            if (matches.length) {
              pages.push(matches);
              cached = { cursor, timeline: page.timeline };
            }
            cursor = next;
          }
          documents.value = pages.reverse().flat();
        } catch {
          if (!stale) failed.value = true;
        } finally {
          if (!stale) loading.value = false;
        }
      }, 150);
      onCleanup(() => {
        stale = true;
        clearTimeout(timer);
        navigation++;
      });
    },
    { flush: 'sync' },
  );

  async function showPage(cursor: number | undefined) {
    const id = ++navigation;
    const history = source();
    if (cursor === undefined || !history) {
      if (visiblePage.value.length) visiblePage.value = [];
      return;
    }
    if (cached?.cursor !== cursor) {
      try {
        const page = await history.load(cursor);
        if (id !== navigation) return;
        cached = { cursor, timeline: page.timeline };
      } catch {
        if (id === navigation) failed.value = true;
        return;
      }
    }
    visiblePage.value = cached.timeline;
  }
  return { documents, loading, failed, visiblePage, showPage, retry: () => retryKey.value++ };
}
