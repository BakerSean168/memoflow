import {
  AttentionCountResponseSchema,
  CleanupResolvedNotificationsResponseSchema,
  CreateNotificationSchema,
  ExecuteNotificationActionResponseSchema,
  ExecuteNotificationActionSchema,
  NotificationListResponseSchema,
  NotificationPreferenceResponseSchema,
  NotificationResponseSchema,
  UnreadCountResponseSchema,
  UpdateNotificationPreferenceSchema,
} from '@memoflow/notification-contracts';
import type {
  ExecuteNotificationActionRes,
  NotificationClientDTO,
} from '@memoflow/notification-contracts';
import type {
  CreateNotificationRequest,
  INotificationApiClient,
  NotificationListResponse,
} from '@memoflow/notification-client';
import type { NotificationController } from '@memoflow/notification/mobile';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { error, ok, type Result } from '@memoflow/transport-contracts/result';
import { offlineContext } from './offline-context';

type QueryResult<T> = Promise<Result<T>>;
type QueryNotificationsRequest = NonNullable<
  Parameters<INotificationApiClient['findNotifications']>[0]
>;

function parseResponse<T>(parse: (value: unknown) => T, value: unknown): Result<T> {
  try {
    return ok(parse(value));
  } catch (cause) {
    return error(
      'INTERNAL_ERROR',
      cause instanceof Error ? cause.message : 'Invalid offline Notification response',
    );
  }
}

function parseDateParam(value: string | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : value;
}

function buildListQuery(params: QueryNotificationsRequest | undefined): Record<string, unknown> {
  if (!params) return {};
  const query: Record<string, unknown> = {};
  if (params.page !== undefined) query.page = params.page;
  if (params.limit !== undefined) query.limit = params.limit;
  if (params.type !== undefined) query.type = params.type;
  if (params.isRead !== undefined) query.isRead = params.isRead;
  if (params.needsAttention !== undefined) query.needsAttention = params.needsAttention;
  if (params.archiveState !== undefined) query.archiveState = params.archiveState;
  if (params.workflowKey !== undefined) query.workflowKey = params.workflowKey;
  if (params.topic !== undefined) query.topic = params.topic;
  if (params.category !== undefined) query.category = params.category;
  const startDate = parseDateParam(params.startDate);
  if (startDate !== undefined) query.startDate = startDate;
  const endDate = parseDateParam(params.endDate);
  if (endDate !== undefined) query.endDate = endDate;
  return query;
}

const parseNotification = (value: unknown): NotificationClientDTO =>
  NotificationResponseSchema.parse(value);
const parseNotificationList = (value: unknown): NotificationListResponse =>
  NotificationListResponseSchema.parse(value);
const parseUnreadCount = (value: unknown) => UnreadCountResponseSchema.parse(value);
const parseAttentionCount = (value: unknown) => AttentionCountResponseSchema.parse(value);
const parseCleanupResolved = (value: unknown) =>
  CleanupResolvedNotificationsResponseSchema.parse(value);
const parseExecuteAction = (value: unknown): ExecuteNotificationActionRes =>
  ExecuteNotificationActionResponseSchema.parse(value) as ExecuteNotificationActionRes;
const parsePreference = (value: unknown) => NotificationPreferenceResponseSchema.parse(value);

export function createOfflineNotificationClient(
  controller: NotificationController,
  getIdentityId: () => string,
  requestSync: () => void,
): INotificationApiClient {
  async function run<T>(
    parse: (value: unknown) => T,
    call: (cx: ExecutionContext) => Promise<Result<unknown>>,
  ): QueryResult<T> {
    const identity = getIdentityId();
    if (!identity) {
      return error('UNAUTHORIZED', 'No matching identity for offline Notification access');
    }
    const result = await call(offlineContext(identity));
    if (!result.ok) return result;
    return parseResponse(parse, result.data);
  }

  async function write<T>(
    parse: (value: unknown) => T,
    call: (cx: ExecutionContext) => Promise<Result<unknown>>,
  ): QueryResult<T> {
    const result = await run(parse, call);
    if (result.ok) requestSync();
    return result;
  }

  return {
    createNotification(request: CreateNotificationRequest) {
      return write(parseNotification, async (cx) => {
        const parsed = CreateNotificationSchema.safeParse(request);
        if (!parsed.success) return error('VALIDATION_ERROR', 'Invalid notification input');
        return controller.create(parsed.data, cx);
      });
    },
    findNotifications(params) {
      return run(parseNotificationList, (cx) => controller.list(buildListQuery(params), cx));
    },
    findNotificationById(id) {
      return run(parseNotification, (cx) => controller.get(id, cx));
    },
    markAsRead(id) {
      return write(parseNotification, (cx) => controller.markAsRead(id, cx));
    },
    markAsUnread(id) {
      return write(parseNotification, (cx) => controller.markAsUnread(id, cx));
    },
    markAllAsRead() {
      return write(parseUnreadCount, (cx) => controller.markAllAsRead(cx.identityId));
    },
    cleanupResolvedNotifications() {
      return write(parseCleanupResolved, (cx) => controller.cleanupResolved(cx.identityId));
    },
    executeAction(request) {
      return write(parseExecuteAction, async (cx) => {
        const parsed = ExecuteNotificationActionSchema.safeParse(request);
        if (!parsed.success) return error('VALIDATION_ERROR', 'Invalid notification action');
        return controller.executeAction(
          parsed.data.notificationId,
          parsed.data.actionKey,
          cx,
          parsed.data.snoozeDurationMs,
        );
      });
    },
    getUnreadCount() {
      return run(parseUnreadCount, (cx) => controller.getUnreadCount(cx.identityId));
    },
    getAttentionCount() {
      return run(parseAttentionCount, (cx) => controller.getAttentionCount(cx.identityId));
    },
    getPreferences() {
      return run(parsePreference, (cx) => controller.getPreferences(cx));
    },
    updatePreferences(request) {
      return write(parsePreference, async (cx) => {
        const parsed = UpdateNotificationPreferenceSchema.safeParse(request);
        if (!parsed.success) return error('VALIDATION_ERROR', 'Invalid notification preferences');
        return controller.updatePreferences(parsed.data, cx);
      });
    },
  };
}
