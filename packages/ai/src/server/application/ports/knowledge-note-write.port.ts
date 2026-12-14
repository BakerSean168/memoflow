import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type { KnowledgeDocumentId } from '@memoflow/repository-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';

/** Owner-issued receipt for one persisted note. */
export interface KnowledgeNoteWriteReceipt {
  bindingId: string;
  documentId: KnowledgeDocumentId;
  relativePath: string;
  /** sha256 of the exact bytes the owner persisted, including its identity marker. */
  contentHash: string;
  created: boolean;
}

interface WriteKnowledgeNoteBaseInput {
  identityId: string;
  context: ExecutionContext;
  contentMarkdown: string;
  /** Stable idempotency key derived from the tool request, not a random value. */
  requestId: string;
}

/** A create never carries identity; the Repository owner mints it. */
export interface CreateKnowledgeNoteInput extends WriteKnowledgeNoteBaseInput {
  operation: 'create';
  relativePath: string;
}

/**
 * An update carries the complete source reference from the preceding read.
 * The owner compares binding, path, content hash and document identity before
 * replacing one byte, so a Vault switch or a concurrent identity change is a
 * conflict instead of an edit to the wrong file.
 */
export interface UpdateKnowledgeNoteInput extends WriteKnowledgeNoteBaseInput {
  operation: 'update';
  source: KnowledgeContextSource;
  /** Identity observed by that read; `null` for ordinary unmanaged Markdown. */
  documentId: KnowledgeDocumentId | null;
}

export type WriteKnowledgeNoteInput = CreateKnowledgeNoteInput | UpdateKnowledgeNoteInput;

export interface WriteKnowledgeNoteResult {
  receipt: KnowledgeNoteWriteReceipt;
}

export interface IKnowledgeNoteWritePort {
  writeKnowledgeNote(input: WriteKnowledgeNoteInput): Promise<WriteKnowledgeNoteResult>;
}
