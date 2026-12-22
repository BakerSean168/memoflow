/**
 * Assistant conversation reads for the Desktop T3 host.
 *
 * T3 owns conversation history inside its own Profile server, so the main
 * process cannot query it directly. The T3 business bridge attaches a bounded
 * projection to each `ai_conversation_*` invocation; this module validates that
 * projection and exposes it through the shared gateway read port. Permission
 * checks and audit still run in the main process through `registerReadTools`.
 */
import { z } from 'zod';
import type { AssistantConversationReadPort } from '@memoflow/agent-gateway';
import { AiConversationMessageSchema, AiConversationSummarySchema } from '@memoflow/agent-gateway';
import { error, ok } from '@memoflow/transport-contracts/result';

const listPayloadSchema = z.strictObject({
  kind: z.literal('list'),
  conversations: z.array(AiConversationSummarySchema).max(50),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});

const transcriptPayloadSchema = z.strictObject({
  kind: z.literal('transcript'),
  conversationId: z.string().min(1).max(200),
  missing: z.literal(true).optional(),
  messages: z.array(AiConversationMessageSchema).max(25),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  hasMore: z.boolean(),
});

const payloadSchema = z.discriminatedUnion('kind', [listPayloadSchema, transcriptPayloadSchema]);

/**
 * Binds the per-invocation T3 projection. Absence is a host failure, not an
 * empty result: an unbound payload must never look like "no conversations".
 */
export function createT3ConversationReadPort(read: () => unknown): AssistantConversationReadPort {
  return {
    async listConversations() {
      const parsed = payloadSchema.safeParse(read());
      if (!parsed.success || parsed.data.kind !== 'list')
        return error('UNAVAILABLE', 'T3 conversation projection is unavailable');
      const { conversations, total, page, pageSize } = parsed.data;
      return ok({ conversations, total, page, pageSize });
    },
    async readConversation(_context, conversationId) {
      const parsed = payloadSchema.safeParse(read());
      if (!parsed.success || parsed.data.kind !== 'transcript')
        return error('UNAVAILABLE', 'T3 conversation projection is unavailable');
      if (parsed.data.conversationId !== conversationId || parsed.data.missing)
        return error('NOT_FOUND', 'Conversation not found');
      const { messages, total, page, pageSize, hasMore } = parsed.data;
      return ok({ conversationId, messages, total, page, pageSize, hasMore });
    },
  };
}
