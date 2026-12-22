import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type {
  IKnowledgeSourcePort,
  KnowledgeSourceNote,
  KnowledgeSourceSummary,
  KnowledgeVaultLocation,
} from '@memoflow/ai/ports';
import {
  KnowledgeDocumentIdSchema,
  type LocalVaultNoteDTO,
  type LocalVaultNoteSummaryDTO,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError, type LocalVaultElectronPort } from '@memoflow/repository/electron';

function visiblePath(path: string) {
  return !path.split('/').some((segment) => segment.startsWith('.'));
}

/** Local Vault is the only Desktop knowledge source; disconnected Vaults return no cloud fallback. */
export class DesktopKnowledgeSourceAdapter implements IKnowledgeSourcePort {
  constructor(private readonly localVault: LocalVaultElectronPort) {}

  async listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeSourceSummary[]> {
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return [];
    if (snapshot.health.state !== 'Available')
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault is temporarily unavailable');

    const { results } = await this.localVault.searchVault({ query, limit });
    const current = await this.localVault.getBinding();
    if (current?.binding.id !== snapshot.binding.id || current.health.state !== 'Available') {
      throw new LocalVaultRuntimeError('CONFLICT', 'The selected Vault changed during search');
    }
    return results
      .filter(({ note }) => visiblePath(note.relativePath))
      .slice(0, limit)
      .map(({ note, matches }) => ({
        ...this.summary(identityId, snapshot.binding.id, snapshot.binding.knowledgeSpaceId, note),
        matches,
      }));
  }

  async getNoteBySource(
    identityId: string,
    source: KnowledgeContextSource,
  ): Promise<KnowledgeSourceNote | null> {
    // An unreadable source (foreign kind or hidden path) is simply absent; a
    // resolvable source that moved to another Vault or version is a conflict
    // and must never be silently re-associated with the current bytes.
    if (source.kind !== 'local_vault' || !visiblePath(source.relativePath)) return null;
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return null;
    if (snapshot.health.state !== 'Available')
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The Vault is temporarily unavailable; cannot verify the knowledge source',
      );
    if (snapshot.binding.id !== source.bindingId)
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        `The Vault changed: the source belongs to binding ${source.bindingId} but the active binding is ${snapshot.binding.id}. Re-search the note in the current Vault.`,
      );
    const note = await this.localVault.readNote({ relativePath: source.relativePath });
    const current = await this.localVault.getBinding();
    if (!current || current.health.state !== 'Available' || current.binding.id !== source.bindingId)
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        `The Vault changed while reading binding ${source.bindingId}. Re-search the note in the current Vault.`,
      );
    if (note.relativePath !== source.relativePath)
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        `The note path changed: the source is ${source.relativePath} but the active note is ${note.relativePath}. Re-search the note.`,
      );
    if (note.contentHash !== source.contentHash)
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        `The note changed since it was read: ${source.relativePath} has content hash ${note.contentHash}, but the source carries ${source.contentHash}. Re-search the note.`,
      );
    return this.toKnowledgeNote(
      identityId,
      snapshot.binding.id,
      snapshot.binding.knowledgeSpaceId,
      note,
    );
  }

  async getNoteById(
    identityId: string,
    knowledgeDocumentId: string,
    knowledgeSpaceId?: string,
  ): Promise<KnowledgeSourceNote | null> {
    const snapshot = await this.localVault.getBinding();
    // A temporarily offline Vault cannot authoritatively confirm a deletion.
    if (snapshot && snapshot.health.state !== 'Available' && knowledgeSpaceId)
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault is temporarily unavailable');
    if (!snapshot || snapshot.health.state !== 'Available') return null;
    if (knowledgeSpaceId && snapshot.binding.knowledgeSpaceId !== knowledgeSpaceId) return null;
    const id = KnowledgeDocumentIdSchema.safeParse(knowledgeDocumentId);
    if (!id.success) return null;
    const match = await this.localVault.findNoteById(id.data);
    if (!match || !visiblePath(match.note.relativePath)) return null;
    if (match.binding.id !== snapshot.binding.id) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        `The Vault changed during knowledge lookup: the document resolved in binding ${match.binding.id} but the active binding is ${snapshot.binding.id}.`,
      );
    }
    return this.toKnowledgeNote(
      identityId,
      match.binding.id,
      match.binding.knowledgeSpaceId,
      match.note,
    );
  }

  /**
   * The binding is the user's own directory choice for this Profile, so the
   * location travels with the read authorization instead of a second consent.
   * Health is reported as observed: an unavailable path is never silently
   * presented as readable.
   */
  async describeVault(_identityId: string): Promise<KnowledgeVaultLocation | null> {
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return null;
    return {
      bindingId: snapshot.binding.id,
      knowledgeSpaceId: snapshot.binding.knowledgeSpaceId,
      displayName: snapshot.binding.displayName,
      rootPath: snapshot.binding.rootPath,
      health: snapshot.health.state,
      observedAt: snapshot.health.observedAt,
    };
  }

  private summary(
    identityId: string,
    repositoryId: string,
    knowledgeSpaceId: string,
    note: LocalVaultNoteSummaryDTO,
  ): KnowledgeSourceSummary {
    return {
      identityId,
      repositoryId,
      knowledgeSpaceId,
      knowledgeDocumentId: note.knowledgeDocumentId,
      sourcePath: note.relativePath,
      sourceContentHash: note.contentHash,
      title: note.title,
      excerpt: note.excerpt,
    };
  }

  private toKnowledgeNote(
    identityId: string,
    repositoryId: string,
    knowledgeSpaceId: string,
    note: LocalVaultNoteDTO,
  ): KnowledgeSourceNote {
    return {
      ...this.summary(identityId, repositoryId, knowledgeSpaceId, note),
      content: note.contentMarkdown,
    };
  }
}
