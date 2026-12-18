import fs from 'node:fs';
import path from 'node:path';
import type {
  KnowledgeNoteCollectionSettings,
  LocalVaultNoteDTO,
  LocalVaultNoteSummaryDTO,
  ScanLocalVaultRes,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import {
  DEFAULT_EXCLUDED_DIRECTORY_NAMES,
  ROOT_INCLUDED_FOLDER,
  isExcludedDirectoryName,
  isKnowledgeNoteFileName,
  isRelativePathIncluded,
  shouldDescendIntoFolder,
} from './knowledge-note-collection-policy';
import {
  MAX_SCAN_ENTRIES,
  NOTE_READ_CONCURRENCY,
  toPortablePath,
} from './local-vault-runtime-policy';
import type { VaultCatalog, VaultReadScope } from './local-vault-runtime-model';
import type { LocalVaultNoteCache } from './local-vault-runtime-note-cache';

export interface WalkNotesOptions {
  requireComplete?: boolean;
  pruneCache?: boolean;
  /** Internal write validation checks uniqueness across the whole physical Vault. */
  validateIdentity?: boolean;
  /** Only the settings picker may enumerate all folder names without reading notes. */
  folders?: Set<string>;
}

export interface WalkNotesHooks {
  assertScope(scope: VaultReadScope): void;
  readNoteInScope(
    scope: VaultReadScope,
    request: { relativePath: string },
  ): Promise<LocalVaultNoteDTO>;
  readCollectionSettings(bindingId: string): Promise<KnowledgeNoteCollectionSettings>;
  noteCache: LocalVaultNoteCache;
}

export async function walkNotesInScope(
  scope: VaultReadScope,
  visit: (note: LocalVaultNoteDTO) => void,
  options: WalkNotesOptions,
  hooks: WalkNotesHooks,
): Promise<{ incomplete: LocalVaultRuntimeError | null; skippedCount: number }> {
  const requireComplete = options.requireComplete ?? false;
  // Built-in directories are skipped while walking, before any entry is read.
  const excludedDirectoryNames = DEFAULT_EXCLUDED_DIRECTORY_NAMES;
  const includedFolders =
    options.validateIdentity || options.folders
      ? [ROOT_INCLUDED_FOLDER]
      : (await hooks.readCollectionSettings(scope.binding.id)).includedFolders;
  hooks.assertScope(scope);
  let entryCount = 0;
  const seenPaths = new Set<string>();
  let incomplete: LocalVaultRuntimeError | null = null;
  let skippedCount = 0;
  const walk = async (directory: string): Promise<void> => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    hooks.assertScope(scope);
    entryCount += entries.length;
    if (entryCount > MAX_SCAN_ENTRIES) {
      throw new LocalVaultRuntimeError(
        'VALIDATION_ERROR',
        'Vault exceeds the complete scan budget of 100,000 directory entries',
      );
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));

    let batch: Promise<LocalVaultNoteDTO>[] = [];
    const flush = async () => {
      const results = await Promise.allSettled(batch);
      batch = [];
      hooks.assertScope(scope);
      for (const result of results) {
        if (result.status === 'fulfilled') {
          visit(result.value);
          continue;
        }
        const error: unknown = result.reason;
        if (
          requireComplete ||
          !(error instanceof LocalVaultRuntimeError) ||
          error.code === 'CONFLICT'
        ) {
          throw error;
        }
        // One unreadable file must not remove readable notes, but it also
        // must not disappear silently: keep a representative error and count.
        skippedCount += 1;
        incomplete ??= error;
      }
    };

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (isExcludedDirectoryName(entry.name, excludedDirectoryNames)) continue;
        const relativeFolder = toPortablePath(path.relative(scope.root, absolutePath));
        if (!shouldDescendIntoFolder(relativeFolder, includedFolders)) continue;
        options.folders?.add(relativeFolder);
        await flush();
        await walk(absolutePath);
        continue;
      }
      if (options.folders || !entry.isFile() || !isKnowledgeNoteFileName(entry.name)) continue;

      const relativePath = toPortablePath(path.relative(scope.root, absolutePath));
      if (!isRelativePathIncluded(relativePath, includedFolders)) continue;
      seenPaths.add(relativePath);
      batch.push(hooks.readNoteInScope(scope, { relativePath }));
      if (batch.length === NOTE_READ_CONCURRENCY) await flush();
    }
    await flush();
  };

  await walk(scope.root);
  hooks.assertScope(scope);
  if (options.pruneCache !== false) {
    for (const relativePath of hooks.noteCache.keys()) {
      if (!seenPaths.has(relativePath)) hooks.noteCache.forget(relativePath);
    }
  }
  return { incomplete, skippedCount };
}

export function buildVaultCatalog(
  scope: VaultReadScope,
  notes: LocalVaultNoteSummaryDTO[],
  byId: Map<string, LocalVaultNoteSummaryDTO[]>,
  incomplete: LocalVaultRuntimeError | null,
  skippedCount: number,
  scannedAt: number,
): VaultCatalog {
  return {
    scope,
    byId,
    incomplete,
    skippedCount,
    scan: {
      binding: scope.binding,
      health: {
        bindingId: scope.binding.id,
        state: 'Available',
        observedAt: scannedAt,
        detail: null,
      },
      notes,
      scannedAt,
    } satisfies ScanLocalVaultRes,
  };
}
