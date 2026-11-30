/**
 * Notification HTTP Adapter
 *
 * HTTP implementation of INotificationApiClient.
 */

import type { Result } from '@memoflow/transport-contracts';
import type { IResultHttpClient } from '@memoflow/http-client';
import type {
  INotificationApiClient,
  CreateNotificationRequest,
  QueryNotificationsRequest,
  NotificationListResponse,
  UnreadCountResponse,
  AttentionCountResponse,
} from '../types';
import type {
  CleanupResolvedNotificationsRes,
  ExecuteNotificationActionReq,
  ExecuteNotificationActionRes,
  NotificationClientDTO,
  NotificationPreferenceClientDTO,
  UpdateNotificationPreferenceReq,
} from '@memoflow/notification-contracts';
import { toNotificationQueryParams } from './notification-http.mapper';

/**
 * NotificationHttpAdapter
 *
 * HTTP 实现的通知 API 客户端
 */
export class NotificationHttpAdapter implements INotificationApiClient {
  private readonly baseUrl = '/notifications';

  constructor(private readonly httpClient: IResultHttpClient) {}

  async createNotification(
    request: CreateNotificationRequest,
  ): Promise<Result<NotificationClientDTO>> {
    return this.httpClient.post(this.baseUrl, request);
  }

  async findNotifications(
    query?: QueryNotificationsRequest,
  ): Promise<Result<NotificationListResponse>> {
    return this.httpClient.get(this.baseUrl, {
      params: query ? toNotificationQueryParams(query) : undefined,
    });
  }

  async findNotificationById(id: string): Promise<Result<NotificationClientDTO>> {
    return this.httpClient.get(`${this.baseUrl}/${id}`);
  }

  async markAsRead(id: string): Promise<Result<NotificationClientDTO>> {
    return this.httpClient.patch(`${this.baseUrl}/${id}/read`);
  }

  async markAsUnread(id: string): Promise<Result<NotificationClientDTO>> {
    return this.httpClient.post(`${this.baseUrl}/${id}/unread`);
  }

  async markAllAsRead(): Promise<Result<{ count: number }>> {
    return this.httpClient.patch(`${this.baseUrl}/read-all`);
  }

  async cleanupResolvedNotifications(): Promise<Result<CleanupResolvedNotificationsRes>> {
    return this.httpClient.post(`${this.baseUrl}/cleanup`, {});
  }

  async executeAction(
    request: ExecuteNotificationActionReq,
  ): Promise<Result<ExecuteNotificationActionRes>> {
    return this.httpClient.post(`${this.baseUrl}/actions`, request);
  }

  async getAttentionCount(): Promise<Result<AttentionCountResponse>> {
    return this.httpClient.get(`${this.baseUrl}/attention-count`);
  }

  async getUnreadCount(): Promise<Result<UnreadCountResponse>> {
    return this.httpClient.get(`${this.baseUrl}/unread-count`);
  }

  async getPreferences(): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.httpClient.get(`${this.baseUrl}/preferences`);
  }

  async updatePreferences(
    request: UpdateNotificationPreferenceReq,
  ): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.httpClient.put(`${this.baseUrl}/preferences`, request);
  }
}

/**
 * Factory function to create NotificationHttpAdapter
 */
export function createNotificationHttpAdapter(
  httpClient: IResultHttpClient,
): NotificationHttpAdapter {
  return new NotificationHttpAdapter(httpClient);
}
