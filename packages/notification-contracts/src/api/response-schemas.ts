/**
 * Notification - Response Schemas (Zod)
 *
 * OpenAPI 响应体 Zod Schema，路由文件统一从此处导入。
 */

import { z } from 'zod';
import { brandedId, openApiJsonValue } from '@memoflow/shared-primitives';
import type { IdentityId } from '@memoflow/shared-primitives';
import type { NotificationId } from '../value-objects/notification-id';
import type { NotificationClientDTO } from '../aggregates/notification-client';
import type { NotificationPreferenceId } from '../value-objects/notification-preference-id';
import { NotificationType } from '../value-objects/notification-type';
import { NotificationCategory } from '../value-objects/notification-category';
import { NotificationChannelType } from '../value-objects/notification-channel-type';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import { UrgencyLevel } from '@memoflow/shared-primitives';
import { QuietHoursSchema } from './notification-preference.dto';
import { NotificationActionIntentSchema } from './notification-action.dto';

/**
 * Notification Fact response schema. Delivery status is intentionally absent.
 */
export const NotificationResponseSchema: z.ZodType<NotificationClientDTO> = z.object({
  id: brandedId<NotificationId>(),
  identityId: brandedId<IdentityId>(),
  workflowKey: z.string(),
  topic: z.string(),
  idempotencyKey: z.string(),
  title: z.string(),
  content: z.string(),
  type: z.enum(NotificationType),
  category: z.enum(NotificationCategory),
  importance: z.enum(ImportanceLevel),
  urgency: z.enum(UrgencyLevel),
  relatedEntityType: z.string().trim().min(1).max(120).nullable().optional(),
  relatedEntityId: z.string().nullable().optional(),
  navigationIntent: z
    .object({
      route: z.string(),
      params: z.record(z.string(), z.string()).optional(),
    })
    .nullable()
    .optional(),
  correlationId: z.string().nullable().optional(),
  causationId: z.string().nullable().optional(),
  isRead: z.boolean(),
  needsAttention: z.boolean().optional(),
  nextAttentionAt: z.number().nullable().optional(),
  readAt: z.number().nullable().optional(),
  actions: z.array(NotificationActionIntentSchema).nullable().optional(),
  metadata: z
    .object({
      icon: z.string().nullable(),
      image: z.string().nullable(),
      color: z.string().nullable(),
      sound: z.string().nullable(),
      badge: z.number().nullable(),
      data: openApiJsonValue.optional(),
    })
    .nullable()
    .optional(),
  expiresAt: z.number().nullable().optional(),
  version: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  deletedAt: z.number().nullable(),
  archivedAt: z.number().nullable(),
});

/** The canonical identity-scoped page returned by Web and Desktop. */
export const NotificationListResponseSchema = z.object({
  notifications: z.array(NotificationResponseSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  hasMore: z.boolean(),
  nextAttentionAt: z.number().nullable(),
  cleanupEligibleCount: z.number().int().nonnegative(),
});

/** The only user-facing deletion command returns a confirmed count. */
export const CleanupResolvedNotificationsResponseSchema = z.object({
  deletedCount: z.number().int().nonnegative(),
});

/**
 * BatchResult Schema
 * Residual 799: BatchOperationResultDTO dual retired — this schema is the sole batch-result shape
 * (semantic BatchOperationResultDTO is z.infer alias).
 */
export const NotificationBatchResultSchema = z.object({
  updatedCount: z.number().optional(),
  deletedCount: z.number().optional(),
});

/**
 * Unread Count Response Schema
 * Residual 801: UnreadCountResponse dual retired — this schema is the sole unread-count shape
 * (semantic UnreadCountResponse is z.infer alias owned here for contracts consumers).
 */
export const UnreadCountResponseSchema = z.object({
  count: z.number(),
});

// Residual 801: UnreadCountResponse dual retired from notification package port interface.
export type UnreadCountResponse = z.infer<typeof UnreadCountResponseSchema>;

/** Same identity-wide projection as the NeedsAttention list. */
export const AttentionCountResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  nextAttentionAt: z.number().nullable(),
});
export type AttentionCountResponse = z.infer<typeof AttentionCountResponseSchema>;

// ============ Inferred response aliases ============
// ADR-047: the RPC map imports ONLY inferred types from `../api`; these aliases
// are the type surface the protocol layer references (no `z.infer` in maps).
// ADR-047：RPC map 只从 `../api` 导入推导类型；这些别名是 protocol 层引用的
// 类型表面（map 内不再出现 `z.infer`）。

export type NotificationResponse = z.infer<typeof NotificationResponseSchema>;
export type NotificationBatchResult = z.infer<typeof NotificationBatchResultSchema>;

/**
 * Notification Preference Response Schema (residual 196)
 *
 * Residual 829: NotificationPreferenceClientDTO dual retired — sole NotificationPreferenceResponseSchema + z.infer
 * (semantic type is z.infer alias in aggregates/notification-preference-client.ts).
 */
export const NotificationPreferenceResponseSchema = z.object({
  id: brandedId<NotificationPreferenceId>(),
  identityId: brandedId<IdentityId>(),
  globalChannels: z.partialRecord(z.enum(NotificationChannelType), z.boolean()),
  workflowOverrides: z.record(
    z.string(),
    z.partialRecord(z.enum(NotificationChannelType), z.boolean()),
  ),
  quietHours: QuietHoursSchema.nullable(),
  version: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  deletedAt: z.number().nullable(),
});
