import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  IAIExecutionRecordPort,
  IKnowledgeIndexRepository,
  KnowledgeDocumentIndexRef,
  IKnowledgeIngestionPort,
  IKnowledgeSourcePort,
} from '../../ports';
import { SyncKnowledgeNotesUseCase } from './sync-knowledge-notes.use-case';
import type {
  SyncKnowledgeNotesOptions,
  SyncKnowledgeNotesResult,
} from './ai-knowledge-index-helpers';

/**
 * 重建全部知识索引
 */
export class ReindexAllKnowledgeUseCase {
  private readonly syncNotes: SyncKnowledgeNotesUseCase;

  constructor(
    private readonly knowledgeSourcePort: IKnowledgeSourcePort,
    private readonly knowledgeIndexRepository: IKnowledgeIndexRepository,
    knowledgeIngestionPort: IKnowledgeIngestionPort,
    executionRecordPort?: IAIExecutionRecordPort,
  ) {
    this.syncNotes = new SyncKnowledgeNotesUseCase(
      knowledgeIndexRepository,
      knowledgeIngestionPort,
      executionRecordPort,
    );
  }

  async execute(
    cx: ExecutionContext,
    limit = 200,
    options?: SyncKnowledgeNotesOptions,
  ): Promise<SyncKnowledgeNotesResult> {
    // Compare all identities, not just the bounded content window. Reading the index
    // first avoids treating a row added during this rebuild as a stale entry.
    const prior = await this.knowledgeIndexRepository.listDocumentRefs(cx.identityId);
    const [resources, manifest] = await Promise.all([
      this.knowledgeSourcePort.listIndexableNotes(cx.identityId, limit),
      this.knowledgeSourcePort.listIndexableDocumentRefs(cx.identityId),
    ]);
    const key = (ref: KnowledgeDocumentIndexRef) =>
      JSON.stringify([ref.knowledgeSpaceId, ref.knowledgeDocumentId]);
    const live = new Set(manifest.map(key));
    for (const ref of prior) {
      if (!live.has(key(ref)))
        await this.knowledgeIndexRepository.removeByDocumentRef(cx.identityId, ref);
    }
    return this.syncNotes.execute(resources, cx, {
      ...options,
      force: options?.force ?? true,
    });
  }
}
