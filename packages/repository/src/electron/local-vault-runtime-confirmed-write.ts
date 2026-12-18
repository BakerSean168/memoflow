import path from 'node:path';
import matter from 'gray-matter';
import {
  KnowledgeDocumentIdSchema,
  type ConfirmedLocalVaultWriteReq,
  type ConfirmedLocalVaultWriteRes,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import {
  parseWritableMarkdown,
  readStableKnowledgeDocumentId,
  withoutIdentityMarker,
} from './local-vault-markdown';
import {
  assertContained,
  assertWritableContent,
  hashContent,
  normalizeRelativeMarkdownPath,
} from './local-vault-runtime-policy';
import type { VaultReadScope } from './local-vault-runtime-model';
import { exclusiveCreate } from './local-vault-runtime-writes';
import type { NoteWriterHooks } from './local-vault-runtime-note-writer';

/** Confirmed (reviewed-proposal) create flow; delegated from the runtime facade. */
export async function writeConfirmedNoteInScope(
  scope: VaultReadScope,
  request: ConfirmedLocalVaultWriteReq,
  hooks: NoteWriterHooks,
): Promise<ConfirmedLocalVaultWriteRes> {
  if (request.expectedBindingId !== scope.binding.id) {
    throw new LocalVaultRuntimeError('CONFLICT', 'The reviewed Vault is no longer selected');
  }
  if (!request.proposalId.trim() || !request.requestId.trim() || request.proposalRevision < 1) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Confirmed proposal metadata is required',
    );
  }
  const parsedDocumentId = KnowledgeDocumentIdSchema.safeParse(request.knowledgeDocumentId);
  if (!parsedDocumentId.success) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Confirmed knowledge document identity is invalid',
    );
  }
  const knowledgeDocumentId = parsedDocumentId.data;
  const requested = parseWritableMarkdown(request.contentMarkdown);
  const requestedFrontmatter = requested.frontmatter;
  const embeddedDocumentId = readStableKnowledgeDocumentId(requestedFrontmatter);
  if (embeddedDocumentId !== null && embeddedDocumentId !== knowledgeDocumentId) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'Confirmed note contains a different memoflow_id marker',
    );
  }
  const contentMarkdown = matter.stringify(
    { content: requested.body },
    { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
    {},
  );
  assertWritableContent(contentMarkdown);

  const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
  const requestContentHash = hashContent(request.contentMarkdown);
  const ledger = await hooks.loadLedger();
  const replay = ledger.entries.find((entry) => entry.requestId === request.requestId);
  if (replay) {
    if (
      replay.bindingId !== scope.binding.id ||
      replay.operation !== 'create' ||
      replay.requestContentHash !== requestContentHash ||
      replay.proposalId !== request.proposalId ||
      replay.proposalRevision !== request.proposalRevision ||
      replay.knowledgeDocumentId !== knowledgeDocumentId ||
      replay.relativePath !== relativePath
    ) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Write request ID was reused for another proposal',
      );
    }
    return {
      bindingId: scope.binding.id,
      note: structuredClone(await hooks.readNoteInScope(scope, { relativePath })),
      created: false,
    };
  }

  // A UI scan may omit unreadable files; absence is only authoritative after
  // a complete identity check. Mutations share one queue with binding changes.
  await hooks.walkNotesForIdentityConflict(scope, knowledgeDocumentId);

  const root = scope.root;
  const candidate = path.resolve(root, relativePath);
  assertContained(root, candidate);
  await hooks.ensureSafeParent(root, path.dirname(candidate));
  hooks.assertScope(scope);

  await exclusiveCreate(candidate, contentMarkdown);

  hooks.invalidateNoteProjection(relativePath);
  const note = structuredClone(await hooks.readNoteInScope(scope, { relativePath }));
  await hooks.appendWriteLedgerEntry(ledger, {
    bindingId: scope.binding.id,
    requestId: request.requestId,
    operation: 'create',
    proposalId: request.proposalId,
    proposalRevision: request.proposalRevision,
    knowledgeDocumentId,
    relativePath,
    contentHash: note.contentHash,
    requestContentHash,
    createdAt: hooks.now(),
  });
  return { bindingId: scope.binding.id, note, created: true };
}
