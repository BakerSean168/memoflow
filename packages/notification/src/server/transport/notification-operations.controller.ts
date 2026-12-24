import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { NotificationOperationsPort } from '../application';

/** Operations/admin controller kept outside the product Inbox port. */
export class NotificationOperationsController {
  constructor(private readonly operations: NotificationOperationsPort) {}

  queryDeadLetters(ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.operations.queryDeadLetters(ctx.identityId);
  }

  replayDeadLetter(operationId: string, ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.operations.replayDeadLetter(operationId, ctx.identityId);
  }

  getDeliveryReceipts(
    ctx: ExecutionContext,
    query?: { limit?: number; lastCursor?: string; since?: string; status?: string },
  ): Promise<Result<unknown>> {
    return this.operations.getDeliveryReceipts(ctx.identityId, query);
  }

  getOperationTimeline(
    ctx: ExecutionContext,
    query?: { status?: string; limit?: number },
  ): Promise<Result<unknown>> {
    return this.operations.getOperationTimeline(ctx.identityId, query);
  }

  getOperationAudit(
    ctx: ExecutionContext,
    query?: { source?: string; operationId?: string; limit?: number },
  ): Promise<Result<unknown>> {
    return this.operations.getOperationAudit(ctx.identityId, query);
  }
}
