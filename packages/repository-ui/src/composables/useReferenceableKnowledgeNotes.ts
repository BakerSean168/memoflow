/**
 * Durable knowledge-document candidates for Goal/Task/AI reference surfaces.
 *
 * Web performs stable-identity filtering + ordering on the server before
 * pagination. Desktop derives the same shape from the bound local Vault.
 * Consumers never paginate arbitrary notes and then filter for memoflow_id.
 */
import { inject, ref } from 'vue';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { onKnowledgeCollectionRefresh } from './useKnowledgeNoteCollection';
import { useRepositoryUiHost } from '../repository-ui-host';

export type ReferenceableKnowledgeNote = {
  documentId: string;
  knowledgeSpaceId: string;
  title: string;
  path: string;
  updatedAt: number;
};

export interface ReferenceableKnowledgeNoteQuery {
  query?: string;
  limit?: number;
}

export function useReferenceableKnowledgeNotes() {
  const repositoryHost = useRepositoryUiHost();
  const service = repositoryHost.useStrictInject(
    repositoryHost.REPOSITORY_SERVICE_KEY,
    'RepositoryService',
  );
  const desktopBridge = inject(repositoryHost.DESKTOP_BRIDGE_KEY, undefined);

  const notes = ref<ReferenceableKnowledgeNote[]>([]);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  let activeAbortController: AbortController | null = null;
  let loadGeneration = 0;
  let lastRequest: ReferenceableKnowledgeNoteQuery | undefined;
  if (desktopBridge)
    onKnowledgeCollectionRefresh(() => {
      notes.value = [];
      if (lastRequest) void load(lastRequest);
    });

  async function load(options: ReferenceableKnowledgeNoteQuery = {}): Promise<void> {
    lastRequest = options;
    const generation = ++loadGeneration;
    activeAbortController?.abort();
    activeAbortController = desktopBridge ? null : new AbortController();
    isLoading.value = true;
    error.value = null;
    const limit = Math.min(Math.max(options.limit ?? 24, 1), 100);
    const query = options.query?.trim() || undefined;

    try {
      const loaded = desktopBridge
        ? await loadLocalVaultNotes(query, limit)
        : await loadProjectionNotes(query, limit, activeAbortController?.signal);
      if (generation !== loadGeneration) return;
      notes.value = loaded;
    } catch (loadError) {
      if (generation !== loadGeneration || isAbortError(loadError)) return;
      notes.value = [];
      error.value = repositoryHost.translateResultError(loadError, (k) => k, {
        fallbackKey: 'common.operationFailed',
      });
    } finally {
      if (generation === loadGeneration) isLoading.value = false;
    }
  }

  async function loadProjectionNotes(
    query: string | undefined,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ReferenceableKnowledgeNote[]> {
    const result = await service.listReferenceableKnowledgeDocuments(
      {
        ...(query ? { query } : {}),
        limit,
      },
      signal ? { signal } : undefined,
    );
    if (!result.ok) throw unwrapOrThrowError(result);

    return result.data.documents.map((document: any) => ({
      documentId: document.documentId,
      knowledgeSpaceId: document.knowledgeSpaceId,
      title: document.title,
      path: document.relativePath,
      updatedAt: Number(document.updatedAt),
    }));
  }

  async function loadLocalVaultNotes(
    query: string | undefined,
    limit: number,
  ): Promise<ReferenceableKnowledgeNote[]> {
    const result = await service.listKnowledgeNotes({
      ...(query ? { query: query.slice(0, 200) } : {}),
      limit,
      stableOnly: true,
      preview: true,
    });
    if (!result.ok) throw unwrapOrThrowError(result);
    return result.data.items.flatMap((note) =>
      note.documentId
        ? [
            {
              documentId: note.documentId,
              knowledgeSpaceId: note.knowledgeSpaceId,
              title: note.title,
              path: note.relativePath,
              updatedAt: note.updatedAt,
            },
          ]
        : [],
    );
  }

  function isAbortError(value: unknown): boolean {
    return value instanceof DOMException && value.name === 'AbortError';
  }

  function cancel(): void {
    lastRequest = undefined;
    loadGeneration += 1;
    activeAbortController?.abort();
    activeAbortController = null;
    isLoading.value = false;
  }

  return {
    notes,
    isLoading,
    error,
    load,
    cancel,
  };
}
