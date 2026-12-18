import { randomUUID } from 'node:crypto';
import type {
  KnowledgeNoteCollectionItem,
  KnowledgeNoteCollectionSettings,
  ListKnowledgeNotesReq,
  ListKnowledgeNotesRes,
  UpdateKnowledgeNoteCollectionSettingsReq,
  LocalVaultNoteSummaryDTO,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import { normalizeSearchValue } from './local-vault-search';
import {
  DEFAULT_COLLECTION_PAGE_SIZE,
  MAX_COLLECTION_PAGE_SIZE,
  decodeCollectionCursor,
  encodeCollectionCursor,
} from './local-vault-runtime-policy';
import type { CollectionSnapshot, VaultCatalog, VaultReadScope } from './local-vault-runtime-model';

export interface CollectionHooks {
  assertScope(scope: VaultReadScope): void;
  getCatalog(): Promise<VaultCatalog | null>;
}

function collectionItemFor(
  bindingId: string,
  knowledgeSpaceId: string,
  note: LocalVaultNoteSummaryDTO,
): KnowledgeNoteCollectionItem {
  return {
    sourceKind: 'LocalVault',
    bindingId,
    knowledgeSpaceId,
    relativePath: note.relativePath,
    contentHash: note.contentHash,
    documentId: note.knowledgeDocumentId,
    title: note.title,
    updatedAt: Number(note.updatedAt),
  };
}

/**
 * Read-only collection view over the catalog under the current settings.
 * Never writes to the Vault; filtering happens before pagination.
 */
export async function listKnowledgeNotesInScope(
  request: ListKnowledgeNotesReq,
  currentSnapshot: CollectionSnapshot | null,
  setSnapshot: (snapshot: CollectionSnapshot) => void,
  hooks: CollectionHooks,
): Promise<ListKnowledgeNotesRes> {
  const limit = Math.min(
    Math.max(request.limit ?? DEFAULT_COLLECTION_PAGE_SIZE, 1),
    MAX_COLLECTION_PAGE_SIZE,
  );
  // A cursor pages through the immutable snapshot its first page built:
  // one Vault scan per load, and external edits between pages can neither
  // duplicate nor drop rows. A fresh load (no cursor) rescans and
  // replaces the snapshot; settings edits and rebinding drop it.
  let snapshot: CollectionSnapshot;
  let offset = 0;
  if (request.cursor) {
    const decoded = decodeCollectionCursor(request.cursor);
    if (!currentSnapshot || currentSnapshot.id !== decoded.snapshotId)
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Collection cursor is invalid');
    snapshot = currentSnapshot;
    offset = decoded.offset;
  } else {
    const catalog = await hooks.getCatalog();
    if (!catalog) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
    hooks.assertScope(catalog.scope);
    const query = normalizeSearchValue(request.query?.trim() ?? '');
    const items = catalog.scan.notes
      .filter((note) => !request.stableOnly || note.knowledgeDocumentId !== null)
      .filter(
        (note) =>
          !query ||
          [note.title, note.relativePath, ...note.aliases].some((value) =>
            normalizeSearchValue(value).includes(query),
          ),
      )
      .map<KnowledgeNoteCollectionItem>((note) =>
        collectionItemFor(catalog.scope.binding.id, catalog.scope.binding.knowledgeSpaceId, note),
      )
      .sort(
        (left, right) =>
          right.updatedAt - left.updatedAt || left.relativePath.localeCompare(right.relativePath),
      );
    snapshot = {
      id: randomUUID(),
      bindingId: catalog.scope.binding.id,
      items,
      complete: catalog.incomplete === null,
      skippedCount: catalog.skippedCount,
    };
    if (!request.preview) setSnapshot(snapshot);
  }
  const page = snapshot.items.slice(offset, offset + limit);
  const next = offset + limit;
  return {
    items: page,
    complete: snapshot.complete,
    ...(snapshot.skippedCount ? { skippedCount: snapshot.skippedCount } : {}),
    ...(!request.preview && next < snapshot.items.length
      ? { cursor: encodeCollectionCursor(snapshot.id, next) }
      : {}),
  };
}

export interface CollectionSettingsHooks {
  captureScope(): Promise<VaultReadScope>;
  assertScope(scope: VaultReadScope): void;
  runMutation<T>(operation: () => Promise<T>): Promise<T>;
  updateSettings(
    bindingId: string,
    settings: UpdateKnowledgeNoteCollectionSettingsReq['settings'],
  ): Promise<KnowledgeNoteCollectionSettings>;
  resetSettings(bindingId: string): Promise<KnowledgeNoteCollectionSettings>;
  invalidateProjection(): void;
}

export async function updateNoteCollectionSettingsInScope(
  request: UpdateKnowledgeNoteCollectionSettingsReq,
  hooks: CollectionSettingsHooks,
): Promise<KnowledgeNoteCollectionSettings> {
  const scope = await hooks.captureScope();
  return hooks.runMutation(async () => {
    hooks.assertScope(scope);
    const settings = await hooks.updateSettings(scope.binding.id, request.settings);
    // The collection projection and every open scan depend on these rules.
    hooks.invalidateProjection();
    return settings;
  });
}

export async function resetNoteCollectionSettingsInScope(
  hooks: CollectionSettingsHooks,
): Promise<KnowledgeNoteCollectionSettings> {
  const scope = await hooks.captureScope();
  return hooks.runMutation(async () => {
    hooks.assertScope(scope);
    const settings = await hooks.resetSettings(scope.binding.id);
    hooks.invalidateProjection();
    return settings;
  });
}

