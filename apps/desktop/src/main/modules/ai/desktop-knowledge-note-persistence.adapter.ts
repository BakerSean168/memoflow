import type { KnowledgeNotePersistedRef } from '@memoflow/ai-contracts';
import type { LocalVaultNoteDTO } from '@memoflow/repository-contracts';
import type {
  CreateKnowledgeNotePersistenceInput,
  CreateKnowledgeNotePersistenceResult,
  IKnowledgeNotePersistencePort,
  IKnowledgeNoteWritePort,
  KnowledgeNoteWriteReceipt,
  WriteKnowledgeNoteInput,
  WriteKnowledgeNoteResult,
} from '@memoflow/ai/ports';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';

/**
 * Desktop knowledge writes hit the selected local Vault directly.
 *
 * Confirmed persistence (`proposalId`/`revision`) is no longer a user review
 * gate; the Goal Plan workflow still allocates its deterministic document
 * identity, so that path uses the confirmed-create boundary. Direct agent
 * writes carry the binding they authorized against and, when updating, the
 * complete source reference from the read. Both paths share the runtime's
 * atomic create/update boundary and return the owner's persisted receipt.
 */
export class DesktopKnowledgeNotePersistenceAdapter
  implements IKnowledgeNotePersistencePort, IKnowledgeNoteWritePort
{
  constructor(private readonly localVault: LocalVaultElectronPort) {}

  async createKnowledgeNote(
    input: CreateKnowledgeNotePersistenceInput,
  ): Promise<CreateKnowledgeNotePersistenceResult> {
    if (input.source && input.source.kind !== 'local_vault') {
      throw new Error('Desktop knowledge persistence requires a local Vault source');
    }
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) throw new Error('No local Vault is selected');

    const result = await this.localVault.writeConfirmedNote({
      expectedBindingId: snapshot.binding.id,
      relativePath: input.path,
      knowledgeDocumentId: input.knowledgeDocumentId,
      contentMarkdown: input.content,
      proposalId: input.proposalId,
      proposalRevision: input.proposalRevision,
      requestId: input.requestId,
    });

    return {
      note: toKnowledgeNoteRef(input.identityId, result.note),
      receipt: toReceipt(result.bindingId, result.note, result.created),
    };
  }

  async writeKnowledgeNote(input: WriteKnowledgeNoteInput): Promise<WriteKnowledgeNoteResult> {
    if (input.operation === 'create') {
      // The binding is captured inside the authorized call, immediately before
      // the owner verifies it, so a Vault switch after authorization conflicts.
      const snapshot = await this.localVault.getBinding();
      if (!snapshot) throw new Error('No local Vault is selected');
      const result = await this.localVault.writeNote({
        operation: 'create',
        expectedBindingId: snapshot.binding.id,
        relativePath: input.relativePath,
        contentMarkdown: input.contentMarkdown,
        requestId: input.requestId,
      });
      return { receipt: toReceipt(result.bindingId, result.note, result.created) };
    }

    if (input.source.kind !== 'local_vault') {
      throw new Error('Desktop knowledge writes require a local Vault source');
    }
    const result = await this.localVault.writeNote({
      operation: 'update',
      expectedBindingId: input.source.bindingId,
      relativePath: input.source.relativePath,
      contentMarkdown: input.contentMarkdown,
      requestId: input.requestId,
      expectedContentHash: input.source.contentHash,
      expectedDocumentId: input.documentId,
    });
    return { receipt: toReceipt(result.bindingId, result.note, result.created) };
  }
}

/**
 * Desktop writes are managed documents. Their persisted AI reference must use
 * the stable KnowledgeDocumentId; a path-derived fallback would silently
 * reintroduce unstable identity after rename or move.
 */
function toKnowledgeNoteRef(
  identityId: string,
  note: LocalVaultNoteDTO,
): KnowledgeNotePersistedRef {
  if (!note.knowledgeDocumentId) {
    throw new Error('Local Vault write did not return a stable KnowledgeDocumentId');
  }
  const timestamp = Number(note.updatedAt);
  return {
    id: note.knowledgeDocumentId,
    repositoryScopeId: `local-vault-${identityId}`,
    name: note.relativePath.split('/').pop() ?? note.title,
    path: note.relativePath,
    mimeType: 'text/markdown',
    size: note.size,
    content: note.contentMarkdown,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/** The owner already computed this hash from the bytes it persisted; never re-derive. */
function toReceipt(
  bindingId: string,
  note: LocalVaultNoteDTO,
  created: boolean,
): KnowledgeNoteWriteReceipt {
  if (!note.knowledgeDocumentId) {
    throw new Error('Local Vault write did not return a stable KnowledgeDocumentId');
  }
  return {
    bindingId,
    documentId: note.knowledgeDocumentId,
    relativePath: note.relativePath,
    contentHash: note.contentHash,
    created,
  };
}
