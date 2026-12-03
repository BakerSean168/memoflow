import type { Prisma } from '@memoflow/database';
import { createAiMessageStore } from './message-store';

/**
 * Transaction-scoped writer for the retained transcript archive tables.
 *
 * It deliberately shares the Profile import transaction so the archive write
 * commits with the rest of the imported Profile (#865 §3.2).
 */
export type { AiMessageImportPort } from '../../application/ports/ai-message-archive.port';
import type { AiMessageImportPort } from '../../application/ports/ai-message-archive.port';

export function createAiMessageImportPort(
  tx: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | '$executeRawUnsafe'>,
): AiMessageImportPort {
  return createAiMessageStore(tx);
}
