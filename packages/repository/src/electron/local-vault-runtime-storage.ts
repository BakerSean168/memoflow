import fs from 'node:fs';
import path from 'node:path';
import {
  LocalVaultBindingClientDTOSchema,
  type LocalVaultBindingClientDTO,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import { isMissing, isTemporaryFile } from './vault-fs-guards';
import { DEFAULT_EXCLUDED_DIRECTORY_NAMES } from './knowledge-note-collection-policy';
import { assertContained, writeJsonAtomically } from './local-vault-runtime-policy';
import type {
  StoredBindingFile,
  VaultReadScope,
  WriteFailureEntry,
  WriteLedger,
  WriteLedgerEntry,
} from './local-vault-runtime-model';

export const SYNC_IGNORED_DIRECTORIES = new Set([
  ...DEFAULT_EXCLUDED_DIRECTORY_NAMES,
  '.memory-flow',
]);

/** Walks the Vault and reports whether any real user content exists for sync inspection. */
export async function containsUserContent(
  scope: VaultReadScope,
  assertScope: (scope: VaultReadScope) => void,
): Promise<boolean> {
  const contains = async (directory: string): Promise<boolean> => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    assertScope(scope);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SYNC_IGNORED_DIRECTORIES.has(entry.name)) continue;
        if (await contains(absolutePath)) return true;
        continue;
      }
      if (!entry.isFile() || isTemporaryFile(entry.name)) continue;
      return true;
    }
    return false;
  };
  return contains(scope.root);
}

export async function ensureSafeParent(root: string, parent: string): Promise<void> {
  assertContained(root, parent);
  const relative = path.relative(root, parent);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.promises.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault write path contains an unsafe link');
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
      await fs.promises.mkdir(current, { mode: 0o700 });
    }
  }
}

export async function loadBindingFile(
  bindingFilePath: string,
  localProfileId: string,
): Promise<StoredBindingFile | null> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(bindingFilePath, 'utf8')) as unknown;
    if (
      !raw ||
      typeof raw !== 'object' ||
      (raw as { schemaVersion?: unknown }).schemaVersion !== 2
    ) {
      // ADR-111 destructive cutover: schemaVersion 1 is unsupported and never migrated.
      return null;
    }
    const candidate = raw as { schemaVersion: 2; binding?: unknown };
    const parsed = LocalVaultBindingClientDTOSchema.safeParse(candidate.binding);
    if (!parsed.success || parsed.data.localProfileId !== localProfileId) {
      throw new LocalVaultRuntimeError(
        'INTERNAL_ERROR',
        'Local Vault binding metadata is invalid for this profile',
      );
    }
    return { schemaVersion: 2, binding: parsed.data };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function saveBindingFile(
  bindingFilePath: string,
  binding: LocalVaultBindingClientDTO,
  invalidateProjection: () => void,
): Promise<void> {
  invalidateProjection();
  await writeJsonAtomically(bindingFilePath, { schemaVersion: 2, binding });
}

export async function loadWriteLedger(writeLedgerFilePath: string): Promise<WriteLedger> {
  try {
    const parsed = JSON.parse(
      await fs.promises.readFile(writeLedgerFilePath, 'utf8'),
    ) as WriteLedger;
    return parsed.schemaVersion === 3 && Array.isArray(parsed.entries)
      ? parsed
      : { schemaVersion: 3, entries: [] };
  } catch (error) {
    if (isMissing(error)) return { schemaVersion: 3, entries: [] };
    throw error;
  }
}

export async function appendWriteLedgerEntry(
  writeLedgerFilePath: string,
  ledger: WriteLedger,
  entry: WriteLedgerEntry,
): Promise<void> {
  ledger.entries.push(entry);
  ledger.entries = ledger.entries.slice(-1000);
  await writeJsonAtomically(writeLedgerFilePath, ledger);
}

export async function recordWriteFailure(
  writeLedgerFilePath: string,
  ledger: WriteLedger,
  entry: WriteFailureEntry,
): Promise<void> {
  try {
    ledger.failures = [...(ledger.failures ?? []), entry].slice(-200);
    await writeJsonAtomically(writeLedgerFilePath, ledger);
  } catch {
    // Best effort: the original write error must remain the surfaced failure.
  }
}
