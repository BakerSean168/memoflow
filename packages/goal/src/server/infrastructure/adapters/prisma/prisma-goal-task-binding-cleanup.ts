import type { Prisma } from '@memoflow/database';
import type { GoalTaskBindingCleanupPort } from '../../../application/ports/goal-task-binding-cleanup.port';

const UNBOUND_REFERENCE = {
  keyResultId: null,
  goalId: null,
  goalProgressMode: null,
  goalProgressTrigger: null,
  goalRecordValue: null,
  goalSuggestedValue: null,
} as const;

/** Transaction-scoped TaskPlan unbinding used by permanent Goal deletion. */
export class PrismaGoalTaskBindingCleanupCapability implements GoalTaskBindingCleanupPort {
  constructor(private readonly tx: Prisma.TransactionClient) {}

  async unbindTaskPlans(identityId: string, goalId: string): Promise<number> {
    const keyResults = await this.tx.keyResult.findMany({
      where: { identityId, goalId },
      select: { id: true },
    });
    const keyResultIds = keyResults.map((row) => row.id);
    const result = await this.tx.taskPlan.updateMany({
      where: {
        identityId,
        OR: [
          { goalId },
          ...(keyResultIds.length > 0 ? [{ keyResultId: { in: keyResultIds } }] : []),
        ],
      },
      data: { ...UNBOUND_REFERENCE, version: { increment: 1 } },
    });
    return result.count;
  }
}
