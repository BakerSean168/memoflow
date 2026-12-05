import type { Prisma } from '@memoflow/database';
import type { PortableCapability } from '@memoflow/data-portability-contracts';
import { createAIConversationPortableCapability } from '../application/ai-conversation-portability';
import { AIConversationPrismaRepository } from './adapters/prisma/ai-conversation-prisma.repository';

export function createAiPrismaPortableCapability(tx: Prisma.TransactionClient) {
  return createAIConversationPortableCapability(new AIConversationPrismaRepository(tx));
}

export function createAiProfileImportCapabilities(
  tx: Prisma.TransactionClient,
): readonly PortableCapability<unknown>[] {
  return [createAiPrismaPortableCapability(tx)];
}
