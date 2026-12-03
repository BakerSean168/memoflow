import type { Prisma } from '@memoflow/database';
import { createAiMessageStore, type AiMessageStore } from './message-store';

/**
 * Transaction-scoped writer for the retained transcript archive tables.
 *
 * It deliberately shares the Profile import transaction so the archive write
 * commits with the rest of the imported Profile (#865 §3.2).
 */
export type AiMessageImportPort = AiMessageStore;

export function createAiMessageImportPort(
  tx: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | '$executeRawUnsafe'>,
): AiMessageImportPort {
  return createAiMessageStore(tx);
}
