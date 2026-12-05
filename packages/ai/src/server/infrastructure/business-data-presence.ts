import type { Prisma } from '@memoflow/database';

/**
 * Owner-scoped presence of product-owned AI data.
 *
 * BYOA stores no transcript inside the product database, so portability
 * presence is limited to the conversation shell and product-side AI records.
 */
export function createAiBusinessDataPresence(
  db: Pick<
    Prisma.TransactionClient,
    | 'aiConversation'
    | 'aiExecutionRecord'
    | 'aiProviderConfig'
    | 'aiProviderSecret'
    | 'aiProviderOnboardingSession'
  >,
): (identityId: string) => Promise<boolean> {
  return async (identityId) => {
    if (await db.aiConversation.findFirst({ where: { identityId }, select: { id: true } }))
      return true;
    if (await db.aiExecutionRecord.findFirst({ where: { identityId }, select: { id: true } }))
      return true;
    if (await db.aiProviderConfig.findFirst({ where: { identityId }, select: { id: true } }))
      return true;
    if (await db.aiProviderSecret.findFirst({ where: { identityId }, select: { id: true } }))
      return true;
    if (
      await db.aiProviderOnboardingSession.findFirst({
        where: { identityId },
        select: { id: true },
      })
    )
      return true;
    return false;
  };
}
