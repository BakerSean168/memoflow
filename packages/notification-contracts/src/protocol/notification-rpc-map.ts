import type {
  CreateNotificationReq,
  CreateNotificationRes,
  NotificationQuery,
  NotificationListRes,
  MarkAsReadBatchReq,
  MarkAsReadBatchRes,
  CleanupResolvedNotificationsReq,
  CleanupResolvedNotificationsRes,
  GetNotificationStatsReq,
  GetNotificationStatsRes,
  ExecuteNotificationActionReq,
  ExecuteNotificationActionRes,
  UpdateNotificationPreferenceReq,
  UpdateNotificationPreferenceRes,
  GetNotificationPreferenceReq,
  GetNotificationPreferenceRes,
} from '../api';
import type {
  MarkNotificationReadInvocation,
  MarkNotificationUnreadInvocation,
  ReplayDeadLetterInvocation,
} from '../api/notification-invocation.schemas';
import type {
  NotificationResponse,
  UnreadCountResponse,
  AttentionCountResponse,
} from '../api/response-schemas';

// === Notification Module RPC Map ===
// Every map entry corresponds to a live transport surface.
export type NotificationRpcMap = {
  // === CRUD / status ===
  'notification:create': [CreateNotificationReq, CreateNotificationRes];
  'notification:mark-read': [MarkNotificationReadInvocation, NotificationResponse];
  'notification:mark-unread': [MarkNotificationUnreadInvocation, NotificationResponse];
  'notification:mark-all-read': [void, UnreadCountResponse];
  'notification:query': [NotificationQuery, NotificationListRes];

  // === Batch operations ===
  'notification:mark-as-read-batch': [MarkAsReadBatchReq, MarkAsReadBatchRes];
  'notification:cleanup-resolved': [
    CleanupResolvedNotificationsReq,
    CleanupResolvedNotificationsRes,
  ];

  // === Statistics ===
  'notification:get-stats': [GetNotificationStatsReq, GetNotificationStatsRes];
  'notification:unread-count': [void, UnreadCountResponse];
  'notification:attention-count': [void, AttentionCountResponse];

  // === Dead-letter ===
  'notification:dead-letter-replay': [ReplayDeadLetterInvocation, NotificationResponse];

  // === Actions (protocol-only; no live transport) ===
  'notification:execute-action': [ExecuteNotificationActionReq, ExecuteNotificationActionRes];

  // === Preferences ===
  'notification-preference:update': [
    UpdateNotificationPreferenceReq,
    UpdateNotificationPreferenceRes,
  ];
  'notification-preference:get': [GetNotificationPreferenceReq, GetNotificationPreferenceRes];
};
