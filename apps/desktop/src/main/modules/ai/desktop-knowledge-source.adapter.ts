import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import { createHash } from 'node:crypto';
import type { IKnowledgeSourcePort, KnowledgeSourceNote } from '@memoflow/ai/ports';
import {
  KnowledgeDocumentIdSchema,
  type LocalVaultSearchResultDTO,
  type LocalVaultNoteDTO,
  type LocalVaultNoteSummaryDTO,
} from '@memoflow/repository-contracts';
import {
  LocalVaultRuntimeError,
  type LocalVaultElectronPort,
  type LocalVaultRuntime,
} from '@memoflow/repository/electron';

function visiblePath(path: string) {
  return !path.split('/').some((segment) => segment.startsWith('.'));
}

/** Local Vault is the only Desktop knowledge source; disconnected Vaults return no cloud fallback. */
export class DesktopKnowledgeSourceAdapter implements IKnowledgeSourcePort {
  constructor(
    private readonly localVault: LocalVaultElectronPort &
      Pick<LocalVaultRuntime, 'commitBoundIndexWrite'>,
  ) {}

  async listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): ReturnType<IKnowledgeSourcePort['listRelevantNotes']> {
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return [];
    if (snapshot.health.state !== 'Available')
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault is temporarily unavailable');

    const results: LocalVaultSearchResultDTO[] = query.trim()
      ? (await this.localVault.searchVault({ query, limit })).results
      : (await this.localVault.scanVault()).notes.map((note) => ({
          note,
          matches: [],
        }));
    const visible = results.filter(({ note }) => visiblePath(note.relativePath)).slice(0, limit);
    const notes = await this.hydrate(
      identityId,
      snapshot.binding.id,
      snapshot.binding.knowledgeSpaceId,
      visible.map(({ note }) => note),
    );
    return notes.map((note, index) => {
      const hit = visible[index]!;
      if (hit.matches.length && hit.note.contentHash !== note.sourceContentHash)
        throw new LocalVaultRuntimeError('CONFLICT', 'Markdown changed during search');
      return { ...note, matches: hit.matches };
    });
  }

  withIndexWrite(repositoryId: string | null, write: () => Promise<void>, sourcePath?: string) {
    return this.localVault.commitBoundIndexWrite(repositoryId, write, sourcePath);
  }

  async readIndexSnapshot(identityId: string, limit: number) {
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return { repositoryId: null, manifest: [], resources: [] };
    if (snapshot.health.state !== 'Available')
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault is temporarily unavailable');
    const scan = await this.localVault.scanVault({ requireComplete: true });
    if (scan.binding.id !== snapshot.binding.id)
      throw new LocalVaultRuntimeError('CONFLICT', 'The Vault changed during index reconciliation');
    const manifest = scan.notes.flatMap(({ knowledgeDocumentId }) =>
      knowledgeDocumentId
        ? [{ knowledgeDocumentId, knowledgeSpaceId: scan.binding.knowledgeSpaceId }]
        : [],
    );
    const resources = await this.hydrate(
      identityId,
      scan.binding.id,
      scan.binding.knowledgeSpaceId,
      scan.notes.filter((note) => note.knowledgeDocumentId !== null).slice(0, limit),
    );
    return { repositoryId: scan.binding.id, manifest, resources };
  }

  async listIndexableNotes(identityId: string, limit: number): Promise<KnowledgeSourceNote[]> {
    const snapshot = await this.localVault.getBinding();
    if (!snapshot) return [];
    if (snapshot.health.state !== 'Available')
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault is temporarily unavailable');
    const scanned = await this.localVault.scanVault();
    return this.hydrate(
      identityId,
      snapshot.binding.id,
      snapshot.binding.knowledgeSpaceId,
      scanned.notes.filter((note) => note.knowledgeDocumentId !== null).slice(0, limit),
    );
  }

  async getNoteBySource(
    identityId: string,
    source: KnowledgeContextSource,
  ): Promise<KnowledgeSourceNote | null> {
    if (source.kind !== 'local_vault' || !visiblePath(source.relativePath)) return null;
    const snapshot = await this.localVault.getBinding();
    if (
      !snapshot ||
      snapshot.health.state !== 'Available' ||
      snapshot.binding.id !== source.bindingId
    )
      return null;
    const note = await this.localVault.readNote({ relativePath: source.relativePath });
    const current = await this.localVault.getBinding();
    if (
      current?.binding.id !== source.bindingId ||
      current.health.state !== 'Available' ||
      note.relativePath !== source.relativePath ||
      note.contentHash !== source.contentHash
    )
      return null;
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
        'The selected Vault changed during knowledge lookup',
      );
    }
    return this.toKnowledgeNote(
      identityId,
      match.binding.id,
      match.binding.knowledgeSpaceId,
      match.note,
    );
  }

  private async hydrate(
    identityId: string,
    repositoryId: string,
    knowledgeSpaceId: string,
    summaries: LocalVaultNoteSummaryDTO[],
  ): Promise<KnowledgeSourceNote[]> {
    const notes = await Promise.all(
      summaries.map(async (summary) => {
        const note = await this.localVault.readNote({ relativePath: summary.relativePath });
        if (note.knowledgeDocumentId !== summary.knowledgeDocumentId) {
          throw new LocalVaultRuntimeError(
            'CONFLICT',
            'Knowledge document identity changed during hydration',
          );
        }
        return this.toKnowledgeNote(identityId, repositoryId, knowledgeSpaceId, note);
      }),
    );
    const current = await this.localVault.getBinding();
    if (current?.binding.id !== repositoryId || current.health.state !== 'Available') {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The selected Vault changed during knowledge hydration',
      );
    }
    return notes;
  }

  private toKnowledgeNote(
    identityId: string,
    repositoryId: string,
    knowledgeSpaceId: string,
    note: LocalVaultNoteDTO,
  ): KnowledgeSourceNote {
    const contentDigest = createHash('sha256').update(note.contentMarkdown).digest('hex');
    return {
      identityId,
      repositoryId,
      knowledgeSpaceId,
      knowledgeDocumentId: note.knowledgeDocumentId,
      sourcePath: note.relativePath,
      sourceContentHash: contentDigest,
      sourceVersion: String(note.updatedAt),
      title: note.title,
      mimeType: 'text/markdown',
      content: note.contentMarkdown,
      metadata: {
        ...note.frontmatter,
        tags: note.tags,
        outgoingLinks: note.outgoingLinks,
        contentDigest,
        knowledgeDocumentId: note.knowledgeDocumentId,
        knowledgeSpaceId,
      },
    };
  }
}
