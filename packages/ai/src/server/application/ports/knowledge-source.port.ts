import type { KnowledgeContextSource } from '@memoflow/ai-contracts';

export interface KnowledgeSourceSummary {
  identityId: string;
  repositoryId: string;
  knowledgeSpaceId: string;
  knowledgeDocumentId: string | null;
  sourcePath: string;
  sourceContentHash: string;
  title?: string;
  excerpt: string;
  matches?: readonly { lineNumber: number; lineContent: string }[];
}

export interface KnowledgeSourceNote extends KnowledgeSourceSummary {
  content: string;
}

export interface IKnowledgeSourcePort {
  listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeSourceSummary[]>;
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
