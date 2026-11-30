/**
 * Notification Client Service
 *
 * Constructor-injected application service for notification management.
 * Uses port interfaces directly, returning Result<T> types throughout.
 *
 * @module application-client/notification-client-service
 */

import type { Result } from '@memoflow/transport-contracts';
import type {
  CleanupResolvedNotificationsRes,
  ExecuteNotificationActionReq,
  ExecuteNotificationActionRes,
  NotificationClientDTO,
  NotificationPreferenceClientDTO,
  UpdateNotificationPreferenceReq,
} from '@memoflow/notification-contracts';
import type {
  INotificationApiClient,
  CreateNotificationRequest,
  QueryNotificationsRequest,
  NotificationListResponse,
  UnreadCountResponse,
  AttentionCountResponse,
} from './ports/notification-api-client.port';

// ─── Client Application Port ────────────────────────────────────────────────

/**
 * Application-facing client port.
 * Identical to INotificationApiClient for this module (pure Result pass-through;
 * one identity-scoped resolved-notification cleanup).
 */
export type NotificationClientPort = INotificationApiClient;

export class NotificationClientService implements INotificationApiClient {
  constructor(private readonly notificationApi: INotificationApiClient) {
    this.createNotification = this.createNotification.bind(this);
    this.findNotifications = this.findNotifications.bind(this);
    this.findNotificationById = this.findNotificationById.bind(this);
    this.markAsRead = this.markAsRead.bind(this);
    this.markAsUnread = this.markAsUnread.bind(this);
    this.markAllAsRead = this.markAllAsRead.bind(this);
    this.cleanupResolvedNotifications = this.cleanupResolvedNotifications.bind(this);
    this.executeAction = this.executeAction.bind(this);
    this.getUnreadCount = this.getUnreadCount.bind(this);
    this.getAttentionCount = this.getAttentionCount.bind(this);
    this.getPreferences = this.getPreferences.bind(this);
    this.updatePreferences = this.updatePreferences.bind(this);
  }

  // ===== Notification Operations =====

  async createNotification(
    request: CreateNotificationRequest,
  ): Promise<Result<NotificationClientDTO>> {
    return this.notificationApi.createNotification(request);
  }

  async findNotifications(
    query?: QueryNotificationsRequest,
  ): Promise<Result<NotificationListResponse>> {
    return this.notificationApi.findNotifications(query);
  }

  async findNotificationById(id: string): Promise<Result<NotificationClientDTO>> {
    return this.notificationApi.findNotificationById(id);
  }

  async markAsRead(id: string): Promise<Result<NotificationClientDTO>> {
    return this.notificationApi.markAsRead(id);
  }

  async markAsUnread(id: string): Promise<Result<NotificationClientDTO>> {
    return this.notificationApi.markAsUnread(id);
  }

  async markAllAsRead(): Promise<Result<{ count: number }>> {
    return this.notificationApi.markAllAsRead();
  }

  async cleanupResolvedNotifications(): Promise<Result<CleanupResolvedNotificationsRes>> {
    return this.notificationApi.cleanupResolvedNotifications();
  }

  async executeAction(
    request: ExecuteNotificationActionReq,
  ): Promise<Result<ExecuteNotificationActionRes>> {
    return this.notificationApi.executeAction(request);
  }

  async getAttentionCount(): Promise<Result<AttentionCountResponse>> {
    return this.notificationApi.getAttentionCount();
  }

  async getUnreadCount(): Promise<Result<UnreadCountResponse>> {
    return this.notificationApi.getUnreadCount();
  }

  async getPreferences(): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.notificationApi.getPreferences();
  }

  async updatePreferences(
    request: UpdateNotificationPreferenceReq,
  ): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.notificationApi.updatePreferences(request);
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/** Create a `NotificationClientService` from any transport adapter. */
export function createNotificationClientService(
  apiClient: INotificationApiClient,
): NotificationClientService {
  return new NotificationClientService(apiClient);
}
