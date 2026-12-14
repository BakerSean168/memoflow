import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type { KnowledgeDocumentIndexRef } from './knowledge-index.port';
import type { KnowledgeSourceNote } from './knowledge-ingestion.port';

export interface IKnowledgeSourcePort {
  listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeSourceNote[]>;
  /** Bounded content and complete membership must describe the same snapshot. */
  readIndexSnapshot(
    identityId: string,
    limit: number,
  ): Promise<{
    repositoryId: string | null;
    manifest: KnowledgeDocumentIndexRef[];
    resources: KnowledgeSourceNote[];
  }>;
  /** Fence derived writes with the source owner, never holding its lock over ingestion. */
  withIndexWrite(
    repositoryId: string | null,
    write: () => Promise<void>,
    sourcePath?: string,
  ): Promise<void>;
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
