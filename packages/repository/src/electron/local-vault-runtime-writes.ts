import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { KnowledgeDocumentId, LocalVaultNoteDTO } from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import type { VaultReadScope } from './local-vault-runtime-model';

/** Whole-Vault identity scan: `documentId` to every path currently carrying it. */
export async function collectVaultDocumentIds(
  scope: VaultReadScope,
  walkNotesForIdentity: (
    scope: VaultReadScope,
    visit: (note: LocalVaultNoteDTO) => void,
  ) => Promise<void>,
): Promise<Map<string, string[]>> {
  const documentIdAtPath = new Map<string, string[]>();
  await walkNotesForIdentity(scope, (note) => {
    if (!note.knowledgeDocumentId) return;
    const paths = documentIdAtPath.get(note.knowledgeDocumentId);
    if (paths) paths.push(note.relativePath);
    else documentIdAtPath.set(note.knowledgeDocumentId, [note.relativePath]);
  });
  return documentIdAtPath;
}

/**
 * Unified first-manage flow for ordinary Markdown: a complete whole-Vault
 * identity scan runs before a fresh owner-owned id is assigned. A UI scan may
 * skip unreadable files, so only the complete walk is authoritative.
 */
export async function mintUniqueDocumentId(
  collectVaultDocumentIdsHook: (scope: VaultReadScope) => Promise<Map<string, string[]>>,
  scope: VaultReadScope,
): Promise<KnowledgeDocumentId> {
  const documentIdAtPath = await collectVaultDocumentIdsHook(scope);
  for (let attempt = 0; attempt < 5; attempt++) {
    const documentId = `kdoc_${randomUUID()}` as KnowledgeDocumentId;
    if (!documentIdAtPath.has(documentId)) return documentId;
  }
  throw new LocalVaultRuntimeError(
    'INTERNAL_ERROR',
    'Could not allocate a unique knowledge document identity',
  );
}

export async function exclusiveCreate(candidate: string, contentMarkdown: string): Promise<void> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(candidate, 'wx', 0o600);
    await handle.writeFile(contentMarkdown, 'utf8');
    await handle.sync();
  } catch (error) {
    if (
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'EEXIST'
    ) {
      throw new LocalVaultRuntimeError('CONFLICT', 'A Vault note already exists at this path');
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

/** Replace file bytes through a synced sibling temp file, never a partial in-place write. */
export async function atomicReplace(candidate: string, contentMarkdown: string): Promise<void> {
  const temporaryPath = `${candidate}.${process.pid}.${randomUUID()}.tmp`;
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(contentMarkdown, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(temporaryPath, candidate);
  } finally {
    await handle?.close();
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
