import type { ChatExecutionProviderConfig, ChatExecutionUsage } from './chat-execution.port';
import type { KnowledgeIndexedNote } from './knowledge-ingestion.port';
import type { KnowledgeDocumentRef } from '@memoflow/repository-contracts';

export interface KnowledgeQueryCitation {
  documentRef: KnowledgeDocumentRef;
  sourcePath: string;
  title?: string;
  chunkIndex: number;
  excerpt: string;
  score: number;
}

export type KnowledgeExecution =
  | { kind: 'provider'; providerConfig: ChatExecutionProviderConfig }
  | { kind: 'local_agent'; connectionId: string; modelId: string };

export interface KnowledgeQueryInput {
  identityId: string;
  execution: KnowledgeExecution;
  question: string;
  indexedNotes: KnowledgeIndexedNote[];
  maxCitations?: number;
  requestId?: string;
}

export interface KnowledgeQueryResult {
  answer: string;
  citations: KnowledgeQueryCitation[];
  usage: ChatExecutionUsage;
}

export interface KnowledgeExpansionInput {
  identityId: string;
  execution: KnowledgeExecution;
  instruction: string;
  currentContent?: string;
  indexedNotes: KnowledgeIndexedNote[];
  maxCitations?: number;
  requestId?: string;
}

export interface KnowledgeExpansionResult {
  expandedContent: string;
  citations: KnowledgeQueryCitation[];
  usage: ChatExecutionUsage;
}

export interface IKnowledgeQueryPort {
  query(input: KnowledgeQueryInput): Promise<KnowledgeQueryResult>;
  expand(input: KnowledgeExpansionInput): Promise<KnowledgeExpansionResult>;
}
