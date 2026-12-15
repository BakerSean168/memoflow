import type { ConversationEventSource } from './conversation-events.port';
import type { AIConversation } from '../aggregates/ai-conversation';

/** Repository-level archive search; cursor is exclusive, newest first. */
export interface ArchivedTitleQuery {
  title: string;
  limit: number;
  before?: { updatedAt: number; id: string };
}

/** Persistence of the product-owned conversation shell only. */
export interface IAIConversationRepository {
  readonly events?: ConversationEventSource;
  /** Applies the status only while the shell still carries the expected version. */
  saveStatus(conversation: AIConversation, expectedVersion: number): Promise<boolean>;
  /** Applies the title only while the shell still carries the expected version. */
  saveTitle(conversation: AIConversation, expectedVersion: number): Promise<boolean>;
  save(conversation: AIConversation): Promise<void>;
  findByIdForIdentity(
    identityId: string,
    id: string,
    options?: { includeDeleted?: boolean },
  ): Promise<AIConversation | null>;
  findByIdentityId(identityId: string): Promise<AIConversation[]>;
  countArchivedTitles(identityId: string, title: string): Promise<number>;
  searchArchivedTitles(identityId: string, query: ArchivedTitleQuery): Promise<AIConversation[]>;
  delete(identityId: string, id: string): Promise<void>;
  /** Advance activity monotonically without overwriting title/config or reviving deleted shells. */
  recordActivity(identityId: string, id: string, at: number): Promise<void>;
}
