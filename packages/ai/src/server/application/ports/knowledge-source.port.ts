import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type { KnowledgeDocumentIndexRef } from './knowledge-index.port';
import type { KnowledgeSourceNote } from './knowledge-ingestion.port';

export interface IKnowledgeSourcePort {
  listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeSourceNote[]>;
  /** Complete membership, independent of the content batch limit. Reject incomplete scans. */
  listIndexableDocumentRefs(identityId: string): Promise<KnowledgeDocumentIndexRef[]>;
  listIndexableNotes(identityId: string, limit: number): Promise<KnowledgeSourceNote[]>;
  getNoteBySource(
    identityId: string,
    source: KnowledgeContextSource,
  ): Promise<KnowledgeSourceNote | null>;
  getNoteById(
    identityId: string,
    knowledgeDocumentId: string,
    knowledgeSpaceId?: string,
  ): Promise<KnowledgeSourceNote | null>;
}
