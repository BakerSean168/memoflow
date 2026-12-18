import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type EnsureStableDocumentIdentityReq,
  type EnsureStableDocumentIdentityRes,
  type KnowledgeDocumentId,
  type LocalVaultNoteDTO,
  type LocalVaultNoteSummaryDTO,
  type LocalVaultNoteWriteReq,
  type LocalVaultNoteWriteRes,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import {
  assertIdentityPatch,
  buildIdentityPatch,
  parseWritableMarkdown,
  readNoteIdentityMarker,
  readStableKnowledgeDocumentId,
  removeIdentityMarker,
  withoutIdentityMarker,
} from './local-vault-markdown';
import matter from 'gray-matter';
import {
  MAX_IDENTITY_WRITE_ATTEMPTS,
  MAX_NOTE_BYTES,
  assertContained,
  assertWritableContent,
  hashContent,
  isPermissionError,
  normalizeRelativeMarkdownPath,
} from './local-vault-runtime-policy';
import { isMissing } from './vault-fs-guards';
import { atomicReplace, exclusiveCreate } from './local-vault-runtime-writes';
import type {
  VaultReadScope,
  WriteFailureEntry,
  WriteLedger,
  WriteLedgerEntry,
} from './local-vault-runtime-model';

export interface NoteWriterHooks {
  assertScope(scope: VaultReadScope): void;
  ensureSafeParent(root: string, parent: string): Promise<void>;
  invalidateNoteProjection(relativePath: string): void;
  readNoteInScope(
    scope: VaultReadScope,
    request: { relativePath: string },
  ): Promise<LocalVaultNoteDTO>;
  mintUniqueDocumentId(scope: VaultReadScope): Promise<KnowledgeDocumentId>;
  collectVaultDocumentIds(scope: VaultReadScope): Promise<Map<string, string[]>>;
  walkNotesForIdentityConflict(
    scope: VaultReadScope,
    knowledgeDocumentId: KnowledgeDocumentId,
  ): Promise<void>;
  loadLedger(): Promise<WriteLedger>;
  appendWriteLedgerEntry(ledger: WriteLedger, entry: WriteLedgerEntry): Promise<void>;
  recordWriteFailure(ledger: WriteLedger, entry: WriteFailureEntry): Promise<void>;
  now(): number;
}

/**
 * Reuse or create the stable `memoflow_id` marker with a metadata-only patch.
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
export async function ensureStableDocumentIdentityInScope(
  scope: VaultReadScope,
  request: EnsureStableDocumentIdentityReq,
  hooks: NoteWriterHooks,
): Promise<EnsureStableDocumentIdentityRes> {
  hooks.assertScope(scope);
  if (request.bindingId !== scope.binding.id) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'The note candidate belongs to another Vault binding',
    );
  }
  const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
  const candidate = path.resolve(scope.root, relativePath);
  assertContained(scope.root, candidate);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(candidate);
  } catch (error) {
    if (isMissing(error)) {
      throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
  }
  if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
    throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note is not editable Markdown');
  }
  if ((stat.mode & 0o222) === 0) {
    throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note is not writable');
  }
  const canonicalPath = await fs.promises.realpath(candidate);
  assertContained(scope.root, canonicalPath);

  // Scan first, read second: the scan is the slow step, so keeping it on the
  // far side of the target read removes the window this bug exploited.
  const documentIdAtPath = await hooks.collectVaultDocumentIds(scope);
  const assertUnique = (documentId: string): void => {
    const otherPaths = (documentIdAtPath.get(documentId) ?? []).filter(
      (carryingPath) => carryingPath !== relativePath,
    );
    if (otherPaths.length > 0) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Knowledge document identity already exists in this Vault',
      );
    }
  };

  const documentId = `kdoc_${randomUUID()}` as KnowledgeDocumentId;
  // `authorized` becomes true on the read that proves the caller observed
  // these exact bytes. Later reads are retries after an editor save, so the
  // patch follows the editor's newest body instead of restoring the old one.
  let authorized = false;
  for (let attempt = 1; attempt <= MAX_IDENTITY_WRITE_ATTEMPTS; attempt++) {
    let raw: string;
    try {
      raw = await fs.promises.readFile(canonicalPath, 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
      }
      throw error;
    }
    hooks.assertScope(scope);
    const contentHash = hashContent(raw);
    const existing = readNoteIdentityMarker(raw);

    if (!authorized) {
      if (existing) {
        // Accept a marker only when the caller's bytes plus exactly that
        // marker line are what is on disk, i.e. a concurrent call already
        // won this identity for the same note.
        const withoutMarker = removeIdentityMarker(raw);
        const wonByConcurrentCall =
          withoutMarker !== null && hashContent(withoutMarker) === request.expectedContentHash;
        if (contentHash !== request.expectedContentHash && !wonByConcurrentCall) {
          throw new LocalVaultRuntimeError(
            'CONFLICT',
            'The note changed since it was read; reload before binding',
          );
        }
        assertUnique(existing);
        return {
          bindingId: scope.binding.id,
          relativePath,
          documentId: existing,
          contentHash,
          created: false,
        };
      }
      if (contentHash !== request.expectedContentHash) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'The note changed since it was read; reload before binding',
        );
      }
      authorized = true;
    } else if (existing) {
      // An editor introduced an identity marker after this call was
      // authorized. Adopting it would need a fresh uniqueness scan, so the
      // caller reloads instead of this runtime guessing an identity.
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The note changed since it was read; reload before binding',
      );
    }

    assertUnique(documentId);
    const patch = buildIdentityPatch(raw, documentId);
    // The exact bytes must parse back to one frontmatter mapping carrying
    // this identity before they replace the note: a verification that only
    // ran after the replace would leave corrupt text on disk.
    assertIdentityPatch(patch, documentId);

    // Verify immediately before the replace. If an editor saved after this
    // read, the next attempt rebuilds the patch from the newer body.
    const currentRaw = await fs.promises.readFile(canonicalPath, 'utf8');
    hooks.assertScope(scope);
    if (hashContent(currentRaw) !== contentHash) continue;

    try {
      await atomicReplace(canonicalPath, patch.patched);
    } catch (error) {
      if (isPermissionError(error)) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note is not writable');
      }
      throw error;
    }
    hooks.invalidateNoteProjection(relativePath);
    return {
      bindingId: scope.binding.id,
      relativePath,
      documentId,
      contentHash: hashContent(patch.patched),
      created: true,
    };
  }

  throw new LocalVaultRuntimeError(
    'CONFLICT',
    'The note kept changing while binding; reload before binding',
  );
}

/**
 * Direct write path for authorized Desktop agents.
 *
 * The caller proves the Vault it authorized against, and for updates the
 * complete source it read: path, content hash and document identity. The
 * owner re-checks all of them, refuses `memoflow_id` values supplied through
 * the body, and mints the identity itself when an ordinary Markdown note is
 * managed for the first time. Successful requests and failures are appended
 * to the same bounded ledger used by confirmed writes, keyed by `requestId`,
 * so a retried tool call never creates a second note.
 */
export async function writeNoteDirectInScope(
  scope: VaultReadScope,
  request: LocalVaultNoteWriteReq,
  hooks: NoteWriterHooks,
): Promise<LocalVaultNoteWriteRes> {
  if (request.expectedBindingId !== scope.binding.id) {
    throw new LocalVaultRuntimeError('CONFLICT', 'The target Vault is no longer selected');
  }
  const requestId = request.requestId.trim();
  if (!requestId) {
    throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'A write request id is required');
  }
  const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
  const root = scope.root;
  const candidate = path.resolve(root, relativePath);
  assertContained(root, candidate);

  const requested = parseWritableMarkdown(request.contentMarkdown);
  const requestedFrontmatter = requested.frontmatter;
  // Parsing here also rejects malformed markers before any file mutation.
  const embeddedDocumentId = readStableKnowledgeDocumentId(requestedFrontmatter);
  const requestContentHash = hashContent(request.contentMarkdown);
  const ledger = await hooks.loadLedger();
  const replay = ledger.entries.find((entry) => entry.requestId === requestId);
  if (replay) {
    if (
      replay.bindingId !== scope.binding.id ||
      replay.operation !== request.operation ||
      replay.relativePath !== relativePath ||
      replay.requestContentHash !== requestContentHash
    ) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Write request ID was reused for different content',
      );
    }
    return {
      bindingId: scope.binding.id,
      note: structuredClone(await hooks.readNoteInScope(scope, { relativePath })),
      created: false,
    };
  }

  if (request.operation === 'create') {
    // Identity is owner-owned on creation too: a body that carries one is
    // either a copy of another document or a stale replay, never authority.
    if (embeddedDocumentId !== null) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Note content must not carry a memoflow_id marker',
      );
    }
    try {
      const linkStat = await fs.promises.lstat(candidate);
      if (linkStat.isSymbolicLink()) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
      }
      throw new LocalVaultRuntimeError('CONFLICT', 'A Vault note already exists at this path');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    const knowledgeDocumentId = await hooks.mintUniqueDocumentId(scope);
    const contentMarkdown = matter.stringify(
      { content: requested.body },
      { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
      {},
    );
    assertWritableContent(contentMarkdown);
    await hooks.ensureSafeParent(root, path.dirname(candidate));
    hooks.assertScope(scope);
    try {
      await exclusiveCreate(candidate, contentMarkdown);
    } catch (error) {
      await hooks.recordWriteFailure(ledger, {
        bindingId: scope.binding.id,
        requestId,
        operation: 'create',
        relativePath,
        code: error instanceof LocalVaultRuntimeError ? error.code : 'INTERNAL_ERROR',
        createdAt: hooks.now(),
      });
      throw error;
    }

    hooks.invalidateNoteProjection(relativePath);
    const note = structuredClone(await hooks.readNoteInScope(scope, { relativePath }));
    await hooks.appendWriteLedgerEntry(ledger, {
      bindingId: scope.binding.id,
      requestId,
      operation: 'create',
      knowledgeDocumentId,
      relativePath,
      contentHash: note.contentHash,
      requestContentHash,
      createdAt: hooks.now(),
    });
    return { bindingId: scope.binding.id, note, created: true };
  }

  let existing: {
    canonicalPath: string;
    contentHash: string;
    knowledgeDocumentId: KnowledgeDocumentId | null;
  };
  try {
    const linkStat = await fs.promises.lstat(candidate);
    if (linkStat.isSymbolicLink()) {
      throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
    }
    if (!linkStat.isFile()) {
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note target is not a file');
    }
    if (linkStat.size > MAX_NOTE_BYTES) {
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note is too large to edit');
    }
    const canonicalPath = await fs.promises.realpath(candidate);
    assertContained(root, canonicalPath);
    const contentMarkdown = await fs.promises.readFile(canonicalPath, 'utf8');
    hooks.assertScope(scope);
    existing = {
      canonicalPath,
      contentHash: hashContent(contentMarkdown),
      knowledgeDocumentId: readNoteIdentityMarker(contentMarkdown),
    };
  } catch (error) {
    if (isMissing(error)) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The note no longer exists at the expected version',
      );
    }
    throw error;
  }

  if (request.expectedContentHash !== existing.contentHash) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'The note changed since it was read; reload before editing',
    );
  }
  if (request.expectedDocumentId !== existing.knowledgeDocumentId) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'The knowledge document identity changed since it was read',
    );
  }
  // Existing managed identity is immutable; an ordinary note may not import
  // one from its body. The owner decides the identity below.
  if (embeddedDocumentId !== null && embeddedDocumentId !== existing.knowledgeDocumentId) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'Note content must not change the memoflow_id marker',
    );
  }
  const knowledgeDocumentId =
    existing.knowledgeDocumentId ?? (await hooks.mintUniqueDocumentId(scope));
  const contentMarkdown = matter.stringify(
    { content: requested.body },
    { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
    {},
  );
  assertWritableContent(contentMarkdown);
  hooks.assertScope(scope);

  try {
    // Verify immediately before replacing. The AI body was authored against
    // the bytes read above, so an editor save in that window must fail
    // explicitly instead of being overwritten by the older AI content.
    const currentMarkdown = await fs.promises.readFile(existing.canonicalPath, 'utf8');
    hooks.assertScope(scope);
    if (hashContent(currentMarkdown) !== existing.contentHash) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The note changed since it was read; reload before editing',
      );
    }
    await atomicReplace(existing.canonicalPath, contentMarkdown);
  } catch (error) {
    await hooks.recordWriteFailure(ledger, {
      bindingId: scope.binding.id,
      requestId,
      operation: 'update',
      relativePath,
      code: error instanceof LocalVaultRuntimeError ? error.code : 'INTERNAL_ERROR',
      createdAt: hooks.now(),
    });
    throw error;
  }

  hooks.invalidateNoteProjection(relativePath);
  const note = structuredClone(await hooks.readNoteInScope(scope, { relativePath }));
  await hooks.appendWriteLedgerEntry(ledger, {
    bindingId: scope.binding.id,
    requestId,
    operation: 'update',
    knowledgeDocumentId,
    relativePath,
    contentHash: note.contentHash,
    requestContentHash,
    createdAt: hooks.now(),
  });
  return { bindingId: scope.binding.id, note, created: false };
}

export function toSummary(note: LocalVaultNoteDTO): LocalVaultNoteSummaryDTO {
  const { contentMarkdown: _contentMarkdown, frontmatter: _frontmatter, ...summary } = note;
  return { ...summary, tags: [...summary.tags], outgoingLinks: [...summary.outgoingLinks] };
}
