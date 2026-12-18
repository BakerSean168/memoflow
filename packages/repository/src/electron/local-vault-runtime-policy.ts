import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LocalVaultRuntimeError } from './local-vault-error';
import {
  KnowledgeNoteCollectionPolicyError,
  assertPathInsideVault,
  normalizeReadableVaultNoteRelativePath,
  normalizeVaultNoteRelativePath,
} from './knowledge-note-collection-policy';

export const MAX_NOTE_BYTES = 2 * 1024 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const MAX_SCAN_ENTRIES = 100_000;
export const NOTE_READ_CONCURRENCY = 8;
export const MAX_SEARCH_RESULTS = 200;
export const DEFAULT_COLLECTION_PAGE_SIZE = 200;
export const MAX_COLLECTION_PAGE_SIZE = 500;
// Budget serialized payloads at 2x their size to allow for JS string/object overhead.
export const MAX_CACHED_NOTE_BYTES = 128 * 1024 * 1024;
// Bounded retries for the metadata-only identity patch: each retry rebuilds the
// patch from the bytes an editor saved, so the editor's body is never replaced.
export const MAX_IDENTITY_WRITE_ATTEMPTS = 3;

export function toPortablePath(value: string): string {
  return value.split(path.sep).join('/');
}

export function rethrowPolicyError(error: unknown): never {
  if (error instanceof KnowledgeNoteCollectionPolicyError) {
    throw new LocalVaultRuntimeError(error.code, error.message);
  }
  throw error;
}

export function normalizeRelativeMarkdownPath(relativePath: string): string {
  try {
    return normalizeVaultNoteRelativePath(relativePath);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

/** Read-only variant: accepts filenames that are legal on the host filesystem. */
export function normalizeReadableMarkdownPath(relativePath: string): string {
  try {
    return normalizeReadableVaultNoteRelativePath(relativePath);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

export function assertContained(root: string, candidate: string): void {
  try {
    assertPathInsideVault(root, candidate);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

export function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

export function hashContent(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function encodeCollectionCursor(snapshotId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ s: snapshotId, o: offset }), 'utf8').toString('base64url');
}

export function decodeCollectionCursor(cursor: string): { snapshotId: string; offset: number } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      o?: unknown;
    };
    if (
      typeof parsed.s === 'string' &&
      parsed.s &&
      Number.isInteger(parsed.o) &&
      (parsed.o as number) >= 0
    )
      return { snapshotId: parsed.s, offset: parsed.o as number };
  } catch {
    // Fall through to the single rejection below.
  }
  throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Collection cursor is invalid');
}

export function assertWritableContent(contentMarkdown: string): void {
  const contentBytes = Buffer.byteLength(contentMarkdown, 'utf8');
  if (contentBytes === 0 || contentBytes > MAX_WRITE_BYTES) {
    throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note content size is invalid');
  }
}

export async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(temporaryPath, filePath);
}
