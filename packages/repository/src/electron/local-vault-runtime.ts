import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  ConfirmedLocalVaultWriteReq,
  ConfirmedLocalVaultWriteRes,
  EnsureStableDocumentIdentityReq,
  EnsureStableDocumentIdentityRes,
  KnowledgeDocumentId,
  KnowledgeNoteCollectionSettings,
  KnowledgeRepositoryContentState,
  ListKnowledgeNotesReq,
  ListKnowledgeNotesRes,
  LocalVaultBindingClientDTO,
  LocalVaultBindingSnapshotDTO,
  LocalVaultGitChanges,
  LocalVaultHealthDTO,
  LocalVaultNoteDTO,
  LocalVaultNoteSummaryDTO,
  LocalVaultNoteWriteReq,
  LocalVaultNoteWriteRes,
  LocalVaultWriteReceipt,
  OpenLocalVaultInObsidianReq,
  ReadLocalVaultNoteReq,
  ScanLocalVaultRes,
  SearchLocalVaultReq,
  SearchLocalVaultRes,
  SelectLocalVaultReq,
  UpdateKnowledgeNoteCollectionSettingsReq,
} from '@memoflow/repository-contracts';
import { readVaultGitChanges } from './local-vault-git';
import { LocalVaultRuntimeError } from './local-vault-error';
import { LocalVaultNoteCollectionSettingsStore } from './local-vault-note-collection-settings';
import {
  ROOT_INCLUDED_FOLDER,
  isRelativePathExcluded,
  isRelativePathIncluded,
} from './knowledge-note-collection-policy';
import { normalizeReadableMarkdownPath } from './local-vault-runtime-policy';
import { createDefaultLocalVaultPlatform } from './local-vault-runtime-platform';
import { LocalVaultNoteCache } from './local-vault-runtime-note-cache';
import { resolveExistingNotePath } from './local-vault-runtime-paths';
import { readNoteInScope } from './local-vault-runtime-note-reader';
import { captureOptionalScope, captureScope, observeHealth } from './local-vault-runtime-health';
import {
  appendWriteLedgerEntry,
  containsUserContent,
  ensureSafeParent,
  loadBindingFile,
  loadWriteLedger,
  recordWriteFailure,
  saveBindingFile,
} from './local-vault-runtime-storage';
import {
  listKnowledgeNotesInScope,
  resetNoteCollectionSettingsInScope,
  updateNoteCollectionSettingsInScope,
} from './local-vault-runtime-collection';
import type { CollectionSettingsHooks } from './local-vault-runtime-collection';
import {
  ensureStableDocumentIdentityInScope,
  toSummary,
  writeNoteDirectInScope,
} from './local-vault-runtime-note-writer';
import { writeConfirmedNoteInScope } from './local-vault-runtime-confirmed-write';
import type {
  CollectionSnapshot,
  LocalVaultElectronPort,
  LocalVaultPlatform,
  LocalVaultRuntimeOptions,
  StoredBindingFile,
  VaultCatalog,
  VaultReadScope,
  WriteFailureEntry,
  WriteLedger,
  WriteLedgerEntry,
} from './local-vault-runtime-model';
import { collectVaultDocumentIds, mintUniqueDocumentId } from './local-vault-runtime-writes';
import { searchVaultInScope } from './local-vault-runtime-search';
import { buildVaultCatalog, walkNotesInScope } from './local-vault-runtime-catalog';
import type { WalkNotesOptions } from './local-vault-runtime-catalog';

export type {
  LocalVaultElectronPort,
  LocalVaultPlatform,
  LocalVaultRuntimeOptions,
} from './local-vault-runtime-model';
export { createElectronLocalVaultPlatform } from './local-vault-runtime-platform';
export { LocalVaultRuntimeError } from './local-vault-error';
export { insertIdentityMarker, removeIdentityMarker } from './local-vault-markdown';

/** Builds the default platform lazily so constructing a runtime stays IO-light. */
function defaultPlatform(): LocalVaultPlatform {
  return createDefaultLocalVaultPlatform();
}

export class LocalVaultRuntime implements LocalVaultElectronPort {
  private readonly platform: LocalVaultPlatform;
  private readonly now: () => number;
  private readonly noteCollectionSettings: LocalVaultNoteCollectionSettingsStore;
  private generation = 0;
  private disposed = false;
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly noteCache = new LocalVaultNoteCache();
  private catalogFlight: { generation: number; promise: Promise<VaultCatalog | null> } | null =
    null;
  private collectionSnapshot: CollectionSnapshot | null = null;

  constructor(private readonly options: LocalVaultRuntimeOptions) {
    this.platform = options.platform ?? defaultPlatform();
    this.now = options.now ?? Date.now;
    this.noteCollectionSettings = new LocalVaultNoteCollectionSettingsStore(
      options.noteCollectionSettingsFilePath ??
        path.join(path.dirname(options.bindingFilePath), 'local-vault-note-collection.json'),
    );
  }

  async getBinding(): Promise<LocalVaultBindingSnapshotDTO | null> {
    await this.mutationTail;
    const generation = this.generation;
    this.assertGeneration(generation);
    const stored = await this.loadBinding();
    this.assertGeneration(generation);
    if (!stored || stored.binding.detachedAt !== null) return null;
    const health = await this.observeHealth(stored.binding);
    this.assertGeneration(generation);
    return {
      binding: stored.binding,
      health,
    };
  }

  async selectVault(
    request: SelectLocalVaultReq = {},
  ): Promise<LocalVaultBindingSnapshotDTO | null> {
    this.assertGeneration(this.generation);
    const selectedPath = await this.platform.selectDirectory({
      suggestedPath: request.suggestedPath,
    });
    if (!selectedPath) return this.getBinding();

    const canonicalRoot = await fs.promises.realpath(selectedPath);
    const stat = await fs.promises.stat(canonicalRoot);
    if (!stat.isDirectory()) {
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Selected Vault must be a directory');
    }

    return this.runMutation(() => this.bindDirectory(canonicalRoot));
  }

  private async bindDirectory(canonicalRoot: string): Promise<LocalVaultBindingSnapshotDTO> {
    const existing = await this.loadBinding();
    if (
      existing?.binding.detachedAt === null &&
      existing.binding.rootPath === canonicalRoot &&
      existing.binding.localProfileId === this.options.localProfileId
    ) {
      return {
        binding: existing.binding,
        health: await this.observeHealth(existing.binding),
      };
    }

    const timestamp = this.now();
    const binding: LocalVaultBindingClientDTO = {
      id: `LocalVaultBindingId_${randomUUID()}` as LocalVaultBindingClientDTO['id'],
      knowledgeSpaceId:
        existing?.binding.knowledgeSpaceId ??
        (`KnowledgeSpaceId_${randomUUID()}` as LocalVaultBindingClientDTO['knowledgeSpaceId']),
      localProfileId: this.options.localProfileId,
      rootPath: canonicalRoot,
      displayName: path.basename(canonicalRoot),
      boundAt: timestamp,
      detachedAt: null,
    };
    if (existing?.binding.detachedAt === null)
      await this.options.beforeReleaseBinding?.(existing.binding.id);
    await this.saveBinding(binding);
    return {
      binding,
      health: {
        bindingId: binding.id,
        state: 'Available',
        observedAt: timestamp,
        detail: null,
      },
    };
  }

  async detachVault(): Promise<void> {
    await this.runMutation(async () => {
      const stored = await this.loadBinding();
      if (!stored || stored.binding.detachedAt !== null) return;
      await this.options.beforeReleaseBinding?.(stored.binding.id);
      await this.saveBinding({
        ...stored.binding,
        detachedAt: this.now(),
      });
    });
  }

  async listRecentWrites(): Promise<LocalVaultWriteReceipt[]> {
    const ledger = await this.loadLedger();
    if (!ledger.entries.length) return [];
    const catalog = await this.getCatalog();
    if (!catalog) return [];
    this.assertScope(catalog.scope);
    const seen = new Set<string>();
    return [...ledger.entries]
      .reverse()
      .flatMap((entry) => {
        if (entry.bindingId && entry.bindingId !== catalog.scope.binding.id) return [];
        if (seen.has(entry.knowledgeDocumentId)) return [];
        const matches = catalog.byId.get(entry.knowledgeDocumentId);
        if (matches?.length !== 1) return [];
        const note = matches[0]!;
        seen.add(entry.knowledgeDocumentId);
        return [
          {
            documentId: note.knowledgeDocumentId!,
            title: note.title,
            relativePath: note.relativePath,
            createdAt: entry.createdAt,
          },
        ];
      })
      .slice(0, 20);
  }

  async getGitChanges(): Promise<LocalVaultGitChanges> {
    const scope = await this.captureScope();
    const settings = await this.noteCollectionSettings.read(scope.binding.id);
    const observation = await readVaultGitChanges(scope.root, settings.includedFolders);
    this.assertScope(scope);
    return { bindingId: scope.binding.id, ...observation, observedAt: this.now() };
  }

  async listVaultFolders(): Promise<string[]> {
    const scope = await this.captureScope();
    const folders = new Set<string>([ROOT_INCLUDED_FOLDER]);
    await this.walkNotes(scope, () => {}, { folders, pruneCache: false });
    return [...folders].sort();
  }

  async scanVault(options?: { requireComplete?: boolean }): Promise<ScanLocalVaultRes> {
    const catalog = await this.getCatalog();
    if (!catalog) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
    this.assertScope(catalog.scope);
    if (options?.requireComplete && catalog.incomplete) throw catalog.incomplete;
    return structuredClone(catalog.scan);
  }

  /**
   * Read-only collection view over the catalog under the current settings.
   * Never writes to the Vault; filtering happens before pagination.
   */
  async listKnowledgeNotes(request: ListKnowledgeNotesReq = {}): Promise<ListKnowledgeNotesRes> {
    return listKnowledgeNotesInScope(
      request,
      this.collectionSnapshot,
      (snapshot) => {
        this.collectionSnapshot = snapshot;
      },
      {
        assertScope: (scope) => this.assertScope(scope),
        getCatalog: () => this.getCatalog(),
      },
    );
  }

  async getNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings> {
    const scope = await this.captureScope();
    this.assertScope(scope);
    return this.noteCollectionSettings.read(scope.binding.id);
  }

  async updateNoteCollectionSettings(
    request: UpdateKnowledgeNoteCollectionSettingsReq,
  ): Promise<KnowledgeNoteCollectionSettings> {
    return updateNoteCollectionSettingsInScope(request, this.collectionSettingsHooks());
  }

  async resetNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings> {
    return resetNoteCollectionSettingsInScope(this.collectionSettingsHooks());
  }

  private collectionSettingsHooks(): CollectionSettingsHooks {
    return {
      captureScope: () => this.captureScope(),
      assertScope: (scope: VaultReadScope) => this.assertScope(scope),
      runMutation: <T>(operation: () => Promise<T>) => this.runMutation(operation),
      updateSettings: (
        bindingId: string,
        settings: UpdateKnowledgeNoteCollectionSettingsReq['settings'],
      ) => this.noteCollectionSettings.update(bindingId, settings),
      resetSettings: (bindingId: string) => this.noteCollectionSettings.reset(bindingId),
      invalidateProjection: () => this.invalidateProjection(),
    };
  }

  private async getCatalog(): Promise<VaultCatalog | null> {
    const generation = this.generation;
    if (this.catalogFlight?.generation === generation) return this.catalogFlight.promise;
    const flight = { generation, promise: this.buildCatalog() };
    this.catalogFlight = flight;
    try {
      return await flight.promise;
    } finally {
      if (this.catalogFlight === flight) this.catalogFlight = null;
    }
  }

  private async buildCatalog(): Promise<VaultCatalog | null> {
    const scope = await this.captureOptionalScope();
    if (!scope) return null;
    const notes: LocalVaultNoteSummaryDTO[] = [];
    const byId = new Map<string, LocalVaultNoteSummaryDTO[]>();
    const { incomplete, skippedCount } = await this.walkNotes(scope, (note) => {
      const summary = toSummary(note);
      notes.push(summary);
      if (summary.knowledgeDocumentId) {
        const matches = byId.get(summary.knowledgeDocumentId) ?? [];
        matches.push(summary);
        byId.set(summary.knowledgeDocumentId, matches);
      }
    });
    return buildVaultCatalog(scope, notes, byId, incomplete, skippedCount, this.now());
  }

  private async walkNotes(
    scope: VaultReadScope,
    visit: (note: LocalVaultNoteDTO) => void,
    options: WalkNotesOptions = {},
  ): Promise<{ incomplete: LocalVaultRuntimeError | null; skippedCount: number }> {
    return walkNotesInScope(scope, visit, options, {
      assertScope: (s) => this.assertScope(s),
      readNoteInScope: (s, request) => this.readNoteInScope(s, request),
      readCollectionSettings: (bindingId) => this.noteCollectionSettings.read(bindingId),
      noteCache: this.noteCache,
    });
  }

  private async isCollected(bindingId: string, relativePath: string): Promise<boolean> {
    const settings = await this.noteCollectionSettings.read(bindingId);
    return (
      isRelativePathIncluded(relativePath, settings.includedFolders) &&
      !isRelativePathExcluded(relativePath, settings.excludedDirectoryNames)
    );
  }

  async readNote(request: ReadLocalVaultNoteReq): Promise<LocalVaultNoteDTO> {
    const scope = await this.captureScope();
    const relativePath = normalizeReadableMarkdownPath(request.relativePath);
    const included = await this.isCollected(scope.binding.id, relativePath);
    this.assertScope(scope);
    if (!included) {
      throw new LocalVaultRuntimeError('NOT_FOUND', 'Note not in the current collection');
    }
    return structuredClone(await this.readNoteInScope(scope, { relativePath }));
  }

  async findNoteById(
    documentId: KnowledgeDocumentId,
  ): ReturnType<LocalVaultElectronPort['findNoteById']> {
    const catalog = await this.getCatalog();
    if (!catalog) return null;
    this.assertScope(catalog.scope);
    if (catalog.incomplete) throw catalog.incomplete;
    const matches = catalog.byId.get(documentId) ?? [];
    if (matches.length > 1) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Knowledge document identity is ambiguous in the active Local Vault',
      );
    }
    const match = matches[0];
    if (!match) return null;
    const note = await this.readNoteInScope(catalog.scope, { relativePath: match.relativePath });
    if (note.knowledgeDocumentId !== documentId) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Knowledge document identity changed during lookup',
      );
    }
    return structuredClone({ binding: catalog.scope.binding, note });
  }

  async searchVault(
    request: SearchLocalVaultReq,
    options: { signal?: AbortSignal } = {},
  ): Promise<SearchLocalVaultRes> {
    return searchVaultInScope(request, options, {
      assertCurrentGeneration: () => this.assertGeneration(this.generation),
      captureScope: (signal) => this.captureScope(signal),
      walkNotes: (scope, visit) => this.walkNotes(scope, visit),
      toSummary,
    });
  }

  async openInObsidian(request: OpenLocalVaultInObsidianReq): Promise<void> {
    const scope = await this.captureScope();
    const targetPath = request.relativePath
      ? await this.resolveExistingNotePath(scope, request.relativePath)
      : scope.root;
    this.assertScope(scope);
    const search = new URLSearchParams({ path: targetPath });
    await this.platform.openExternal(`obsidian://open?${search.toString()}`);
  }

  async writeConfirmedNote(
    request: ConfirmedLocalVaultWriteReq,
  ): Promise<ConfirmedLocalVaultWriteRes> {
    const scope = await this.captureScope();
    return this.runMutation(() => {
      this.assertScope(scope);
      return writeConfirmedNoteInScope(scope, request, this.writerHooks());
    });
  }

  async writeNote(request: LocalVaultNoteWriteReq): Promise<LocalVaultNoteWriteRes> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      return writeNoteDirectInScope(scope, request, this.writerHooks());
    });
  }

  /**
   * Reuse or create the stable identity marker with a metadata-only patch.
   *
   * The operation is conditional on the active binding, the relative path and
   * the exact bytes the caller observed. A concurrent identity write is
   * recognised by stripping exactly the marker line this runtime adds, so the
   * winner's ID is reused instead of minting a second one.
   *
   * The whole-Vault uniqueness scan runs *before* the target read so the
   * verified read and the patch write stay adjacent: an editor save landing in
   * that window makes the verified re-read fail, and the patch is rebuilt from
   * the bytes the editor just saved instead of replacing them. Retries are
   * bounded; exhausting them is an explicit conflict, never a silent overwrite.
   */
  async ensureStableDocumentIdentity(
    request: EnsureStableDocumentIdentityReq,
  ): Promise<EnsureStableDocumentIdentityRes> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      return ensureStableDocumentIdentityInScope(scope, request, this.writerHooks());
    });
  }

  private writerHooks() {
    return {
      assertScope: (scope: VaultReadScope) => this.assertScope(scope),
      ensureSafeParent: (root: string, parent: string) => this.ensureSafeParent(root, parent),
      invalidateNoteProjection: (relativePath: string) =>
        this.invalidateNoteProjection(relativePath),
      readNoteInScope: (scope: VaultReadScope, request: { relativePath: string }) =>
        this.readNoteInScope(scope, request),
      mintUniqueDocumentId: (scope: VaultReadScope) =>
        mintUniqueDocumentId((sc) => this.collectVaultDocumentIds(sc), scope),
      collectVaultDocumentIds: (scope: VaultReadScope) => this.collectVaultDocumentIds(scope),
      walkNotesForIdentityConflict: (
        scope: VaultReadScope,
        knowledgeDocumentId: KnowledgeDocumentId,
      ) =>
        this.walkNotes(
          scope,
          (note) => {
            if (note.knowledgeDocumentId === knowledgeDocumentId) {
              throw new LocalVaultRuntimeError(
                'CONFLICT',
                'Knowledge document identity already exists in this Vault',
              );
            }
          },
          { requireComplete: true, pruneCache: false, validateIdentity: true },
        ).then(() => undefined),
      loadLedger: () => this.loadLedger(),
      appendWriteLedgerEntry: (ledger: WriteLedger, entry: WriteLedgerEntry) =>
        appendWriteLedgerEntry(this.options.writeLedgerFilePath, ledger, entry),
      recordWriteFailure: (ledger: WriteLedger, entry: WriteFailureEntry) =>
        recordWriteFailure(this.options.writeLedgerFilePath, ledger, entry),
      now: () => this.now(),
    };
  }

  async inspectSyncContent(): Promise<KnowledgeRepositoryContentState> {
    const scope = await this.captureScope();
    return (await containsUserContent(scope, (s) => this.assertScope(s))) ? 'NonEmpty' : 'Empty';
  }

  async commitBoundIndexWrite(
    bindingId: string | null,
    write: () => Promise<void>,
    sourcePath?: string,
  ): Promise<void> {
    return this.runExclusive(async () => {
      const stored = await this.loadBinding();
      const active = stored?.binding.detachedAt === null ? stored.binding : null;
      if (
        (active?.id ?? null) !== bindingId ||
        (active && (await this.observeHealth(active)).state !== 'Available')
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'Vault binding changed or is unavailable');
      }
      // Settings can be narrowed while an earlier note is being ingested.
      // Cleanup is still allowed; content and failure rows must be in scope.
      if (
        sourcePath !== undefined &&
        (!active || !(await this.isCollected(active.id, sourcePath)))
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'Note left the current collection');
      }
      this.assertGeneration(this.generation);
      await write();
    });
  }

  private async collectVaultDocumentIds(scope: VaultReadScope): Promise<Map<string, string[]>> {
    return collectVaultDocumentIds(scope, (wScope, visit) =>
      this.walkNotes(wScope, visit, {
        requireComplete: true,
        pruneCache: false,
        validateIdentity: true,
      }).then(() => undefined),
    );
  }

  private runMutation<T>(operation: () => Promise<T>): Promise<T> {
    this.catalogFlight = null;
    return this.runExclusive(operation);
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.mutationTail.then(() => {
      this.assertGeneration(this.generation);
      return operation();
    });
    this.mutationTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private assertScope(scope: VaultReadScope): void {
    this.assertGeneration(scope.generation);
    if (scope.signal?.aborted) {
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault operation was cancelled');
    }
  }

  private assertGeneration(generation: number): void {
    if (this.disposed || generation !== this.generation) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The selected Vault changed during the operation',
      );
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.invalidateProjection();
    // Finish any write already past its exclusive file creation before releasing the profile.
    await this.mutationTail;
  }

  private invalidateProjection(): void {
    this.generation++;
    this.collectionSnapshot = null;
    this.invalidateCatalogProjection();
  }

  /**
   * One Vault note's bytes changed on disk. Every projection derived from the
   * previous bytes is stale: a catalog built during the write, the cached note
   * at this path and any open collection page. Writers and identity injection
   * call this immediately after the bytes land.
   */
  private invalidateNoteProjection(relativePath: string): void {
    this.catalogFlight = null;
    this.noteCache.forget(relativePath);
    this.collectionSnapshot = null;
  }

  /**
   * Drop derived scan data without invalidating the binding generation:
   * settings edits and identity writes change the projection but not the Vault.
   */
  private invalidateCatalogProjection(): void {
    this.catalogFlight = null;
    this.noteCache.clear();
  }

  private async resolveExistingNotePath(
    scope: VaultReadScope,
    relativePathValue: string,
  ): Promise<string> {
    return resolveExistingNotePath(scope, relativePathValue, (s) => this.assertScope(s));
  }

  private async readNoteInScope(
    scope: VaultReadScope,
    request: ReadLocalVaultNoteReq,
  ): Promise<LocalVaultNoteDTO> {
    return readNoteInScope(scope, request, (s) => this.assertScope(s), this.noteCache);
  }

  private async captureOptionalScope(): Promise<VaultReadScope | null> {
    return captureOptionalScope(
      this.generation,
      () => this.getBinding(),
      (s) => this.assertScope(s),
    );
  }

  private async captureScope(signal?: AbortSignal): Promise<VaultReadScope> {
    return captureScope(
      () => this.captureOptionalScope(),
      (s) => this.assertScope(s),
      signal,
    );
  }

  private async observeHealth(binding: LocalVaultBindingClientDTO): Promise<LocalVaultHealthDTO> {
    return observeHealth(binding, this.now);
  }

  private async loadBinding(): Promise<StoredBindingFile | null> {
    return loadBindingFile(this.options.bindingFilePath, this.options.localProfileId);
  }

  private async saveBinding(binding: LocalVaultBindingClientDTO): Promise<void> {
    await saveBindingFile(this.options.bindingFilePath, binding, () => this.invalidateProjection());
  }

  private async loadLedger(): Promise<WriteLedger> {
    return loadWriteLedger(this.options.writeLedgerFilePath);
  }

  private async ensureSafeParent(root: string, parent: string): Promise<void> {
    return ensureSafeParent(root, parent);
  }
}

export { atomicReplace, exclusiveCreate } from './local-vault-runtime-writes';

export function createLocalVaultRuntime(options: LocalVaultRuntimeOptions): LocalVaultRuntime {
  return new LocalVaultRuntime(options);
}
