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

/**
 * Where this Profile's Vault sits on the machine, so an agent's own file tools
 * can open its Markdown. A location is not a write grant: note edits still go
 * through the owner write tools.
 */
export interface KnowledgeVaultLocation {
  bindingId: string;
  knowledgeSpaceId: string;
  displayName: string;
  /** Canonical absolute path of the bound Vault root. */
  rootPath: string;
  health: 'Available' | 'Missing' | 'Unreadable';
  observedAt: number;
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
  /**
   * Hands the caller the current Vault root and its observed health. Absent when
   * the host cannot locate one: the locate tool is then not registered at all
   * rather than answering from a guess.
   */
  describeVault?(identityId: string): Promise<KnowledgeVaultLocation | null>;
}
