/**
 * Notification IPC Adapter
 *
 * IPC implementation of INotificationApiClient for Electron desktop apps.
 */

import type { Result } from '@memoflow/transport-contracts';
import { NotificationChannels } from '@memoflow/desktop-contracts';
import type {
  IResultIpcClient,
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

export class NotificationIpcAdapter implements INotificationApiClient {
  constructor(private readonly ipcClient: IResultIpcClient) {}

  async createNotification(
    request: CreateNotificationRequest,
  ): Promise<Result<NotificationClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.CREATE, request);
  }

  async findNotifications(
    query?: QueryNotificationsRequest,
  ): Promise<Result<NotificationListResponse>> {
    return this.ipcClient.invoke(NotificationChannels.LIST, query);
  }

  async findNotificationById(id: string): Promise<Result<NotificationClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.GET, id);
  }

  async markAsRead(id: string): Promise<Result<NotificationClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.MARK_READ, id);
  }

  async markAsUnread(id: string): Promise<Result<NotificationClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.MARK_UNREAD, id);
  }

  async markAllAsRead(): Promise<Result<{ count: number }>> {
    return this.ipcClient.invoke(NotificationChannels.MARK_ALL_READ);
  }

  async cleanupResolvedNotifications(): Promise<Result<CleanupResolvedNotificationsRes>> {
    return this.ipcClient.invoke(NotificationChannels.CLEANUP_RESOLVED, {});
  }

  async executeAction(
    request: ExecuteNotificationActionReq,
  ): Promise<Result<ExecuteNotificationActionRes>> {
    return this.ipcClient.invoke(NotificationChannels.EXECUTE_ACTION, request);
  }

  async getAttentionCount(): Promise<Result<AttentionCountResponse>> {
    return this.ipcClient.invoke(NotificationChannels.GET_ATTENTION_COUNT);
  }

  async getUnreadCount(): Promise<Result<UnreadCountResponse>> {
    return this.ipcClient.invoke(NotificationChannels.GET_UNREAD_COUNT);
  }

  async getPreferences(): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.PREFERENCES_GET);
  }

  async updatePreferences(
    request: UpdateNotificationPreferenceReq,
  ): Promise<Result<NotificationPreferenceClientDTO>> {
    return this.ipcClient.invoke(NotificationChannels.PREFERENCES_UPDATE, request);
  }
}

export function createNotificationIpcAdapter(ipcClient: IResultIpcClient): NotificationIpcAdapter {
  return new NotificationIpcAdapter(ipcClient);
}
