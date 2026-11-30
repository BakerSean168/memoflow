/**
 * Notification Batch Operations
 *
 * This file contains DTOs for batch operations on notifications.
 * Includes marking multiple notifications as read, and resolved-notification cleanup.
 */

import { z } from 'zod';
import { brandedId } from '@memoflow/shared-primitives';
import type { NotificationId } from '../value-objects/notification-id';
import type { BatchOperationResultDTO } from '../dtos/batch-result.dto';
import type { CleanupResolvedNotificationsResponseSchema } from './response-schemas';

// ============================================================================
// BATCH Operations
// ============================================================================

/** Residual 671: shared notification id-batch request (batch mark-read). */
// Residual 799: batch mark-read reuses BatchOperationResultDTO; cleanup has its own required count.

export const NotificationIdsBatchSchema = z.object({
  notificationIds: z.array(brandedId<NotificationId>()).min(1),
});

export type MarkAsReadBatchReq = z.infer<typeof NotificationIdsBatchSchema>;
export type MarkAsReadBatchRes = BatchOperationResultDTO;

/** Identity-scoped cleanup. No mode, cutoff, or caller-selected IDs. */
export const CleanupResolvedNotificationsSchema = z.object({}).strict();
export type CleanupResolvedNotificationsReq = z.infer<typeof CleanupResolvedNotificationsSchema>;
export type CleanupResolvedNotificationsRes = z.infer<
  typeof CleanupResolvedNotificationsResponseSchema
>;
