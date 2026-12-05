import type { AssistantConversationMessageCountSource } from '../../../application/services/assistant-conversation-external-source';

/**
 * Conversation message counts for the product-owned external projection.
 *
 * BYOA keeps transcripts outside product storage and the retired transcript
 * archive tables are no longer read, so the product database has no message
 * rows to count. The projection therefore reports zero messages for every
 * owned conversation instead of querying a removed archive.
 */
export function createAssistantConversationMessageCountSource(): AssistantConversationMessageCountSource {
  return {
    async countsByIdentity() {
      return new Map<string, number>();
    },

    async countByIdentity() {
      return 0;
    },
  };
}
