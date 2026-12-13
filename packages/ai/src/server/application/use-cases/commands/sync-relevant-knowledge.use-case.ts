import { AIExecutionError } from '../../../../shared/ai-execution-error';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  IAIExecutionRecordPort,
  IKnowledgeIndexRepository,
  IKnowledgeIngestionPort,
  IKnowledgeSourcePort,
  KnowledgeSourceNote,
} from '../../ports';
import { SyncKnowledgeNotesUseCase } from './sync-knowledge-notes.use-case';
import {
  mergeUniqueNotes,
  type SyncKnowledgeNotesOptions,
  type SyncKnowledgeNotesResult,
} from './ai-knowledge-index-helpers';

/**
 * 同步相关知识资源
 */
export class SyncRelevantKnowledgeUseCase {
  private readonly syncNotes: SyncKnowledgeNotesUseCase;

  constructor(
    private readonly knowledgeSourcePort: IKnowledgeSourcePort,
    private readonly knowledgeIndexRepository: IKnowledgeIndexRepository,
    knowledgeIngestionPort: IKnowledgeIngestionPort,
    executionRecordPort?: IAIExecutionRecordPort,
  ) {
    this.syncNotes = new SyncKnowledgeNotesUseCase(
      knowledgeSourcePort,
      knowledgeIndexRepository,
      knowledgeIngestionPort,
      executionRecordPort,
    );
  }

  async execute(
    query: string,
    limit: number,
    cx: ExecutionContext,
    options?: SyncKnowledgeNotesOptions,
  ): Promise<{
    resources: KnowledgeSourceNote[];
    sync: SyncKnowledgeNotesResult;
  }> {
    const requestedLimit = Math.max(limit, 1);
    const candidateLimit = Math.min(Math.max(requestedLimit * 4, 24), 80);
    const indexedCandidates = await this.knowledgeIndexRepository.findRelevantNotes(
      cx.identityId,
      query,
      candidateLimit,
    );
    // Batch lookups share the Vault's in-flight catalog scan. A failed read is not evidence of deletion.
    const hydrated = await Promise.all(
      indexedCandidates.map(({ knowledgeDocumentId, knowledgeSpaceId }) =>
        this.knowledgeSourcePort.getNoteById(cx.identityId, knowledgeDocumentId, knowledgeSpaceId),
      ),
    );
    for (const [index, note] of hydrated.entries()) {
      if (note !== null) continue;
      const { repositoryId, knowledgeDocumentId, knowledgeSpaceId } = indexedCandidates[index]!;
      await this.knowledgeSourcePort.withIndexWrite(repositoryId, () =>
        this.knowledgeIndexRepository.removeByDocumentRef(cx.identityId, {
          knowledgeDocumentId,
          knowledgeSpaceId,
        }),
      );
    }
    const hydratedIndexedNotes = mergeUniqueNotes(
      hydrated.filter((note): note is KnowledgeSourceNote => note !== null),
    );
    const relevantNotes =
      hydratedIndexedNotes.length >= Math.min(requestedLimit, 6)
        ? []
        : await this.knowledgeSourcePort.listRelevantNotes(cx.identityId, query, candidateLimit);
    // Unmanaged hits are evidence, not permission to substitute unrelated managed notes.
    if (
      !hydratedIndexedNotes.length &&
      relevantNotes.length &&
      !relevantNotes.some((note) => note.knowledgeDocumentId)
    )
      throw new AIExecutionError(
        'knowledge_identity_required',
        'Matching notes need a stable identity',
      );
    const fallbackNotes =
      hydratedIndexedNotes.length + relevantNotes.length >= Math.min(requestedLimit, 6)
        ? []
        : await this.knowledgeSourcePort.listIndexableNotes(cx.identityId, candidateLimit);
    const resources = mergeUniqueNotes([
      ...hydratedIndexedNotes,
      ...relevantNotes,
      ...fallbackNotes,
    ]).slice(0, candidateLimit);
    const sync = await this.syncNotes.execute(resources, cx, options);
    if (!sync.indexedNotes.length && sync.failedCount)
      throw new AIExecutionError('knowledge_index_failed', 'All matching notes failed to index');
    return {
      resources,
      sync,
    };
  }
}
