import type { z } from 'zod';
import type { NotificationListResponseSchema } from '../api/response-schemas';
import type { NotificationCategory, NotificationType } from '../value-objects';

export type NotificationListResultDTO = z.infer<typeof NotificationListResponseSchema>;

export interface NotificationStatsDTO {
  unreadCount: number;
  totalCount: number;
  byCategory: Record<NotificationCategory, number>;
  byType: Record<NotificationType, number>;
  readState: { read: number; unread: number };
}
