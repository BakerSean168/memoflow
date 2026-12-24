/** Product Notification controller shared by HTTP and IPC transports. */
import type { Result } from '@memoflow/transport-contracts/result';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { NotificationInboxPort } from '../application';
import { NotificationQuerySchema } from '@memoflow/notification-contracts';
import type {
  CreateNotificationReq,
  ExecuteNotificationActionRes,
  MarkAsReadBatchReq,
  UpdateNotificationPreferenceReq,
} from '@memoflow/notification-contracts';
import { formatZodErrors } from '@memoflow/utils/result';

export class NotificationController {
  constructor(private readonly inbox: NotificationInboxPort) {}

  async create(input: CreateNotificationReq, ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.inbox.createNotification({
      ...input,
      identityId: ctx.identityId,
    });
  }

  async list(query: Record<string, unknown>, ctx: ExecutionContext): Promise<Result<unknown>> {
    const parsed = NotificationQuerySchema.safeParse(query);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: '参数验证失败',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.inbox.listNotifications({
      ...parsed.data,
      identityId: ctx.identityId,
    });
  }

  async get(id: string, ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.inbox.getNotification(id, ctx.identityId);
  }

  async markAsRead(id: string, ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.inbox.markAsRead(id, ctx.identityId);
  }

  async markAsUnread(id: string, ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.inbox.markAsUnread(id, ctx.identityId);
  }

  async markAllAsRead(identityId: string): Promise<Result<{ count: number }>> {
    const result = await this.inbox.markAllAsRead(identityId);
    if (!result.ok) return result as Result<{ count: number }>;
    const count = typeof result.data === 'number' ? result.data : 0;
    return ok({ count });
  }

  async getAttentionCount(identityId: string): Promise<Result<unknown>> {
    return this.inbox.getAttentionCount(identityId);
  }

  async getUnreadCount(identityId: string): Promise<Result<unknown>> {
    return this.inbox.getUnreadCount(identityId);
  }

  async batchMarkAsRead(
    input: MarkAsReadBatchReq,
    ctx: ExecutionContext,
  ): Promise<Result<{ updatedCount: number }>> {
    const result = await this.inbox.batchMarkAsRead(input, ctx.identityId);
    if (!result.ok) return result as Result<{ updatedCount: number }>;
    const updatedCount = typeof result.data === 'number' ? result.data : 0;
    return ok({ updatedCount });
  }

  async cleanupResolved(identityId: string): Promise<Result<{ deletedCount: number }>> {
    return this.inbox.cleanupResolvedNotifications(identityId);
  }

  async getPreferences(ctx: ExecutionContext): Promise<Result<unknown>> {
    return this.inbox.getPreferences(ctx.identityId);
  }

  async updatePreferences(
    input: UpdateNotificationPreferenceReq,
    ctx: ExecutionContext,
  ): Promise<Result<unknown>> {
    return this.inbox.updatePreferences(input, ctx.identityId);
  }

  async executeAction(
    notificationId: string,
    actionKey: string,
    ctx: ExecutionContext,
    snoozeDurationMs?: number,
  ): Promise<Result<ExecuteNotificationActionRes>> {
    return this.inbox.executeAction(notificationId, actionKey, ctx.identityId, snoozeDurationMs);
  }
}
