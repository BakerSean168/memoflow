import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type {
  NotificationCategory,
  NotificationEventMap,
  NotificationServerDTO,
  NotificationType,
  NotificationChannelType,
} from '@memoflow/notification-contracts';
import type { ImportanceLevel, UrgencyLevel } from '@memoflow/shared-primitives';
import type {
  INotificationRepository,
  NotificationDeliveryUsage,
  NotificationOutboxDispatchPlan,
} from '../../../domain/repositories/i-notification-repository';
import type { NotificationDeliveryDecision } from '../../../domain/services/notification-policy';
import { Notification } from '../../../domain/aggregates/notification';
import {
  NotificationId,
  NotificationAction,
  NotificationMetadata,
} from '../../../domain/value-objects';
import { createTypedEventPublisher, eventBus, flushDomainEvents } from '@memoflow/utils/domain';
// Residual 1025: sole parseJsonSafe (local dual retired).
import { parseJsonSafe } from '@memoflow/utils/shared';

const notificationEventPublisher = createTypedEventPublisher<NotificationEventMap>(eventBus);

interface NotificationRow {
  id: string;
  identity_id: string;
  title: string;
  content: string;
  type: string;
  category: string;
  workflow_key: string;
  topic: string;
  idempotency_key: string;
  importance: string | null;
  urgency: string | null;
  related_entity_type: string | null;
  related_entity_id: string | null;
  navigation_intent: string | null;
  correlation_id: string | null;
  causation_id: string | null;
  is_read: number | null;
  read_at: string | null;
  metadata: string | null;
  actions: string | null;
  expires_at: string | null;
  version: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  archived_at: string | null;
}

// Residual 1101 keep-boundary: PowerSync row ISO string → number|null (empty/invalid → null).
// Soft residual 1101: projection unknown→undefined and AI positive-only keep-boundaries (no force-merge).
// Soft residual 1141: auth PowerSync toMillis (same string→null shape; co-located; no force-merge).
function toTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? null : timestamp;
}

function toServerDTO(row: NotificationRow): NotificationServerDTO {
  return {
    id: row.id as NotificationServerDTO['id'],
    identityId: row.identity_id as NotificationServerDTO['identityId'],
    workflowKey: row.workflow_key,
    topic: row.topic,
    idempotencyKey: row.idempotency_key,
    title: row.title,
    content: row.content,
    type: row.type as NotificationType,
    category: row.category as NotificationCategory,
    importance: (row.importance ?? 'Moderate') as ImportanceLevel,
    urgency: (row.urgency ?? 'Medium') as UrgencyLevel,
    relatedEntityType: row.related_entity_type as never,
    relatedEntityId: row.related_entity_id,
    navigationIntent: parseJsonSafe(row.navigation_intent),
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    isRead: row.read_at !== null,
    readAt: toTimestamp(row.read_at),
    actions: parseJsonSafe<NotificationServerDTO['actions']>(row.actions),
    metadata: parseJsonSafe<NotificationServerDTO['metadata']>(row.metadata),
    expiresAt: toTimestamp(row.expires_at),
    version: row.version ?? 1,
    createdAt: toTimestamp(row.created_at) ?? Date.now(),
    updatedAt: toTimestamp(row.updated_at) ?? Date.now(),
    deletedAt: toTimestamp(row.deleted_at),
    archivedAt: toTimestamp(row.archived_at),
  };
}

function hydrateNotification(row: NotificationRow): Notification {
  const dto = toServerDTO(row);

  return Notification.load({
    id: NotificationId.of(String(dto.id)),
    identityId: dto.identityId,
    workflowKey: dto.workflowKey,
    topic: dto.topic,
    idempotencyKey: dto.idempotencyKey,
    title: dto.title,
    content: dto.content,
    type: dto.type,
    category: dto.category,
    importance: dto.importance,
    urgency: dto.urgency,
    relatedEntityType: dto.relatedEntityType ?? null,
    relatedEntityId: dto.relatedEntityId ?? null,
    correlationId: dto.correlationId ?? null,
    causationId: dto.causationId ?? null,
    isRead: dto.isRead,
    readAt: dto.readAt ?? null,
    actions: dto.actions?.map((action) => NotificationAction.fromDTO(action)) ?? null,
    metadata: dto.metadata ? NotificationMetadata.fromDTO(dto.metadata) : null,
    navigationIntent: dto.navigationIntent ?? null,
    expiresAt: dto.expiresAt ?? null,
    version: dto.version,
    deletedAt: dto.deletedAt ? new Date(dto.deletedAt) : null,
    archivedAt: dto.archivedAt ? new Date(dto.archivedAt) : null,
    createdAt: new Date(dto.createdAt),
    updatedAt: new Date(dto.updatedAt),
  });
}

import { NotificationOutboxDispatchInputSchema } from '@memoflow/reliable-messaging-contracts';
import { randomUUID } from 'crypto';
import type { NotificationMetricsService } from '../../../domain/services/notification-metrics-service';

/**
 * `notification_interactions`, `${this.tables.decisions}` and
 * `${this.tables.dispatches}` are owned by the canonical PowerSync schema.
 * At runtime they are writable SQLite views, so this adapter must never try to
 * create tables or indexes for them.
 */
export class PowerSyncNotificationRepository implements INotificationRepository {
  constructor(
    private readonly db: IElectronDatabase,
    private readonly metricsService?: NotificationMetricsService,
    private readonly scope: 'shared' | 'routine-local' | 'desktop-local' = 'shared',
  ) {}

  private get tables() {
    return this.scope !== 'shared'
      ? {
          facts: 'routine_local_notifications',
          decisions: 'routine_local_notification_delivery_decisions',
          dispatches: 'routine_local_notification_dispatch_outbox',
        }
      : {
          facts: 'notifications',
          decisions: 'notification_delivery_decisions',
          dispatches: 'notification_dispatch_outbox',
        };
  }

  // Action, mutation, portability and delivery still only use the local Fact table.
  async findReadonlyHistory(identityId: string, id?: string): Promise<Notification[]> {
    if (this.scope !== 'desktop-local') return [];
    const rows = await this.db.getAll<NotificationRow>(
      `
      SELECT historic.*
      FROM notifications historic
      WHERE historic.identity_id = ? AND historic.desktop_historic = 1
        AND historic.deleted_at IS NULL ${id === undefined ? '' : 'AND historic.id = ?'}
        AND EXISTS (
          SELECT 1 FROM notification_desktop_cutovers c
          WHERE c.id = historic.identity_id AND c.protocol_version = 1 AND c.mode = 'desktop-local'
        )
        AND NOT EXISTS (
          SELECT 1 FROM routine_local_notifications local
          WHERE local.identity_id = historic.identity_id
            AND (
              local.idempotency_key = historic.idempotency_key OR EXISTS (
                SELECT 1 FROM notification_sync_events request
                WHERE request.identity_id = historic.identity_id AND request.kind = 'requested'
                  AND request.legacy_fact_key = historic.idempotency_key
                  AND request.request_id = CASE WHEN json_valid(local.metadata)
                    THEN json_extract(local.metadata, '$.data.requestId') ELSE NULL END
              )
            )
        )
    `,
      id === undefined ? [identityId] : [identityId, id],
    );
    return rows.map((row) =>
      hydrateNotification({
        ...row,
        navigation_intent: null,
        actions: null,
        read_at: row.read_at ?? row.created_at,
        archived_at: row.archived_at ?? row.created_at,
      }),
    );
  }

  async save(
    notification: Notification,
    outboxDispatches?: NotificationOutboxDispatchPlan[],
    deliveryDecisions?: readonly NotificationDeliveryDecision[],
  ): Promise<void> {
    const dto = notification.toServerDTO();
    if (
      this.scope === 'routine-local' &&
      outboxDispatches?.some((plan) => plan.source !== 'routine-local')
    ) {
      throw new Error('Routine-local notifications require routine-local dispatch requests');
    }
    await this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional<{ id: string }>(
        `SELECT id FROM ${this.tables.facts} WHERE id = ? LIMIT 1`,
        [dto.id],
      );

      if (existing) {
        await tx.execute(
          `UPDATE ${this.tables.facts}
            SET identity_id = ?, workflow_key = ?, topic = ?, idempotency_key = ?,
                title = ?, content = ?, type = ?, category = ?, importance = ?, urgency = ?,
                is_read = ?, read_at = ?, related_entity_type = ?, related_entity_id = ?,
                navigation_intent = ?, correlation_id = ?, causation_id = ?, metadata = ?, actions = ?,
                expires_at = ?, version = ?, updated_at = ?, deleted_at = ?, archived_at = ?
          WHERE id = ?`,
          [
            dto.identityId,
            dto.workflowKey,
            dto.topic,
            dto.idempotencyKey,
            dto.title,
            dto.content,
            dto.type,
            dto.category,
            dto.importance,
            dto.urgency,
            dto.isRead ? 1 : 0,
            dto.readAt ? new Date(dto.readAt).toISOString() : null,
            dto.relatedEntityType ?? null,
            dto.relatedEntityId ?? null,
            dto.navigationIntent ? JSON.stringify(dto.navigationIntent) : null,
            dto.correlationId ?? null,
            dto.causationId ?? null,
            dto.metadata ? JSON.stringify(dto.metadata) : null,
            dto.actions ? JSON.stringify(dto.actions) : null,
            dto.expiresAt ? new Date(dto.expiresAt).toISOString() : null,
            dto.version,
            new Date(dto.updatedAt).toISOString(),
            dto.deletedAt ? new Date(dto.deletedAt).toISOString() : null,
            dto.archivedAt ? new Date(dto.archivedAt).toISOString() : null,
            dto.id,
          ],
        );
      } else {
        await tx.execute(
          `INSERT INTO ${this.tables.facts} (
            id, identity_id, workflow_key, topic, idempotency_key, title, content, type, category,
            importance, urgency, is_read, read_at, related_entity_type, related_entity_id,
            navigation_intent, correlation_id, causation_id, metadata, actions, expires_at,
            version, created_at, updated_at, deleted_at, archived_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            dto.id,
            dto.identityId,
            dto.workflowKey,
            dto.topic,
            dto.idempotencyKey,
            dto.title,
            dto.content,
            dto.type,
            dto.category,
            dto.importance,
            dto.urgency,
            dto.isRead ? 1 : 0,
            dto.readAt ? new Date(dto.readAt).toISOString() : null,
            dto.relatedEntityType ?? null,
            dto.relatedEntityId ?? null,
            dto.navigationIntent ? JSON.stringify(dto.navigationIntent) : null,
            dto.correlationId ?? null,
            dto.causationId ?? null,
            dto.metadata ? JSON.stringify(dto.metadata) : null,
            dto.actions ? JSON.stringify(dto.actions) : null,
            dto.expiresAt ? new Date(dto.expiresAt).toISOString() : null,
            dto.version,
            new Date(dto.createdAt).toISOString(),
            new Date(dto.updatedAt).toISOString(),
            dto.deletedAt ? new Date(dto.deletedAt).toISOString() : null,
            dto.archivedAt ? new Date(dto.archivedAt).toISOString() : null,
          ],
        );
      }

      if (outboxDispatches && outboxDispatches.length > 0) {
        const nowIso = new Date().toISOString();
        for (const outboxInput of outboxDispatches) {
          const validatedInput = NotificationOutboxDispatchInputSchema.parse(outboxInput);
          const existingOutbox = await tx.getOptional<{ id: string }>(
            `SELECT id FROM ${this.tables.dispatches} WHERE idempotency_key = ? LIMIT 1`,
            [validatedInput.idempotencyKey],
          );

          if (!existingOutbox) {
            const notificationId = String(dto.id);
            await tx.execute(
              `INSERT INTO ${this.tables.dispatches} (
              id, identity_id, notification_id, source, occurrence_key, channel,
              payload_json, idempotency_key, status, attempt, fencing_token, next_retry_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
              [
                validatedInput.operationId,
                validatedInput.identityId,
                notificationId,
                validatedInput.source,
                validatedInput.occurrenceKey,
                validatedInput.channel,
                validatedInput.payloadJson,
                validatedInput.idempotencyKey,
                outboxInput.deferUntil ? 'retryable' : 'pending',
                outboxInput.deferUntil?.toISOString() ?? null,
                nowIso,
                nowIso,
              ],
            );
            this.metricsService?.recordPersisted();
          }
        }
      }

      for (const decision of deliveryDecisions ?? []) {
        const nowIso = new Date().toISOString();
        const existingDecision = await tx.getOptional<{ id: string }>(
          `SELECT id FROM ${this.tables.decisions} WHERE notification_id = ? AND channel = ? LIMIT 1`,
          [dto.id, decision.channel],
        );
        if (existingDecision) {
          await tx.execute(
            `UPDATE ${this.tables.decisions}
             SET outcome = ?, reason = ?, preference_source = ?, retry_at = ?, updated_at = ?
           WHERE id = ?`,
            [
              decision.outcome,
              decision.reason,
              decision.preferenceSource ?? null,
              decision.retryAt?.toISOString() ?? null,
              nowIso,
              existingDecision.id,
            ],
          );
        } else {
          await tx.execute(
            `INSERT INTO ${this.tables.decisions} (
             id, identity_id, notification_id, channel, outcome, reason, preference_source,
             retry_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              randomUUID(),
              dto.identityId,
              dto.id,
              decision.channel,
              decision.outcome,
              decision.reason,
              decision.preferenceSource ?? null,
              decision.retryAt?.toISOString() ?? null,
              nowIso,
              nowIso,
            ],
          );
        }
      }
    });
    flushDomainEvents(notificationEventPublisher, notification);
  }

  async saveMany(notifications: Notification[]): Promise<void> {
    for (const notification of notifications) {
      await this.save(notification);
    }
  }

  async softDeleteReadIfUnchanged(
    notification: Notification,
    expectedVersion: number,
    expectedUpdatedAt: number,
  ): Promise<boolean> {
    const dto = notification.toServerDTO();
    if (dto.deletedAt === null) return false;
    const deletedAt = new Date(dto.deletedAt).toISOString();
    const saved = await this.db.writeTransaction(async (tx) => {
      // PowerSync views report zero rowsAffected. Check and write under one transaction.
      const row = await tx.getOptional<{ version: number | null; updated_at: string }>(
        `SELECT version, updated_at FROM ${this.tables.facts} WHERE id = ? AND identity_id = ? AND read_at IS NOT NULL AND deleted_at IS NULL`,
        [dto.id, dto.identityId],
      );
      if (
        !row ||
        (row.version ?? 1) !== expectedVersion ||
        toTimestamp(row.updated_at) !== expectedUpdatedAt
      )
        return false;
      await tx.execute(
        `UPDATE ${this.tables.facts} SET deleted_at = ?, updated_at = ? WHERE id = ? AND identity_id = ?`,
        [deletedAt, new Date(dto.updatedAt).toISOString(), dto.id, dto.identityId],
      );
      return true;
    });
    if (saved) flushDomainEvents(notificationEventPublisher, notification);
    return saved;
  }

  async getDeliveryUsage(
    identityId: string,
    workflowKey: string,
    channel: NotificationChannelType,
    now: Date,
  ): Promise<NotificationDeliveryUsage> {
    const hourStart = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const dayStart = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const row = await this.db.getOptional<{ hour_count: number | null; day_count: number | null }>(
      `SELECT
         SUM(CASE WHEN n.created_at >= ? THEN 1 ELSE 0 END) AS hour_count,
         COUNT(*) AS day_count
       FROM ${this.tables.decisions} d
       JOIN ${this.tables.facts} n ON n.id = d.notification_id
       WHERE d.identity_id = ?
         AND d.channel = ?
         AND d.outcome IN ('enqueued', 'deferred')
         AND n.workflow_key = ?
         AND n.created_at >= ?`,
      [hourStart, identityId, channel, workflowKey, dayStart],
    );
    return { hourCount: Number(row?.hour_count ?? 0), dayCount: Number(row?.day_count ?? 0) };
  }

  async findByIdForIdentity(
    identityId: string,
    id: string,
    _options?: { includeChildren?: boolean },
  ): Promise<Notification | null> {
    // Cancelled desktop requests remain tombstoned for deduplication but
    // a stale window must not be able to invoke an Owner action through them.
    const status = this.scope === 'desktop-local' ? 'AND deleted_at IS NULL' : '';
    const row = await this.db.getOptional<NotificationRow>(
      `SELECT * FROM ${this.tables.facts} WHERE id = ? AND identity_id = ? ${status} LIMIT 1`,
      [id, identityId],
    );
    if (!row) return null;
    return hydrateNotification(row);
  }

  async findByIdempotencyKey(
    identityId: string,
    idempotencyKey: string,
  ): Promise<Notification | null> {
    const row = await this.db.getOptional<NotificationRow>(
      `SELECT * FROM ${this.tables.facts} WHERE identity_id = ? AND idempotency_key = ? LIMIT 1`,
      [identityId, idempotencyKey],
    );
    if (!row) return null;
    return hydrateNotification(row);
  }

  async findByIdentityId(
    identityId: string,
    options?: {
      includeChildren?: boolean;
      includeRead?: boolean;
      includeDeleted?: boolean;
      archiveState?: 'active' | 'archived' | 'all';
      limit?: number;
      offset?: number;
    },
  ): Promise<Notification[]> {
    const filters = ['identity_id = ?'];
    const params: unknown[] = [identityId];

    if (!options?.includeDeleted) {
      filters.push('deleted_at IS NULL');
    }
    if (options?.includeRead === false) {
      filters.push('read_at IS NULL');
    }
    if (options?.archiveState === 'active' || options?.archiveState === undefined) {
      filters.push('archived_at IS NULL');
    } else if (options.archiveState === 'archived') {
      filters.push('archived_at IS NOT NULL');
    }

    let sql = `SELECT * FROM ${this.tables.facts} WHERE ${filters.join(' AND ')} ORDER BY created_at DESC`;
    if (typeof options?.limit === 'number') {
      sql += ' LIMIT ?';
      params.push(options.limit);
      if (typeof options?.offset === 'number') {
        sql += ' OFFSET ?';
        params.push(options.offset);
      }
    }

    const rows = await this.db.getAll<NotificationRow>(sql, params);
    return rows.map(hydrateNotification);
  }

  async findByCategory(
    identityId: string,
    category: NotificationCategory,
    options?: { archiveState?: 'active' | 'archived' | 'all'; limit?: number; offset?: number },
  ): Promise<Notification[]> {
    return this.findByIdentityId(identityId, {
      ...options,
      includeDeleted: false,
    }).then((items) => items.filter((item) => item.toServerDTO().category === category));
  }

  async findUnread(
    identityId: string,
    options?: { archiveState?: 'active' | 'archived' | 'all'; limit?: number },
  ): Promise<Notification[]> {
    return this.findByIdentityId(identityId, {
      includeRead: false,
      includeDeleted: false,
      archiveState: options?.archiveState,
      limit: options?.limit,
    });
  }

  async findByRelatedEntity(
    identityId: string,
    relatedEntityType: string,
    relatedEntityId: string,
    options?: { archiveState?: 'active' | 'archived' | 'all' },
  ): Promise<Notification[]> {
    const archiveFilter =
      options?.archiveState === 'archived'
        ? 'AND archived_at IS NOT NULL'
        : options?.archiveState === 'all'
          ? ''
          : 'AND archived_at IS NULL';
    const rows = await this.db.getAll<NotificationRow>(
      `SELECT * FROM ${this.tables.facts}
        WHERE identity_id = ?
          AND related_entity_type = ?
          AND related_entity_id = ?
          AND deleted_at IS NULL
          ${archiveFilter}
        ORDER BY created_at DESC`,
      [identityId, relatedEntityType, relatedEntityId],
    );
    return rows.map(hydrateNotification);
  }

  async exists(identityId: string, id: string): Promise<boolean> {
    return (await this.findByIdForIdentity(identityId, id)) !== null;
  }

  async countUnread(identityId: string): Promise<number> {
    const row = await this.db.getOptional<{ count: number }>(
      `SELECT COUNT(*) as count
         FROM ${this.tables.facts}
        WHERE identity_id = ?
          AND deleted_at IS NULL
          AND archived_at IS NULL
          AND read_at IS NULL`,
      [identityId],
    );
    return Number(row?.count ?? 0);
  }

  async countByCategory(_identityId: string): Promise<Record<NotificationCategory, number>> {
    const rows = await this.db.getAll<{ category: NotificationCategory; count: number }>(
      `SELECT category, COUNT(*) as count
         FROM ${this.tables.facts}
        WHERE identity_id = ?
          AND deleted_at IS NULL
        GROUP BY category`,
      [_identityId],
    );

    const counts = {
      Task: 0,
      Goal: 0,
      Schedule: 0,
      Reminder: 0,
      Account: 0,
      System: 0,
      Other: 0,
    } as Record<NotificationCategory, number>;

    for (const row of rows) {
      counts[row.category] = Number(row.count ?? 0);
    }

    return counts;
  }

  async markManyAsRead(identityId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    await this.db.execute(
      `UPDATE ${this.tables.facts}
          SET is_read = 1,
              read_at = ?,
              updated_at = ?
        WHERE identity_id = ?
          AND id IN (${placeholders})`,
      [new Date().toISOString(), new Date().toISOString(), identityId, ...ids],
    );
  }

  async markAllAsRead(identityId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute(
      `UPDATE ${this.tables.facts}
          SET is_read = 1,
              read_at = COALESCE(read_at, ?),
              updated_at = ?
        WHERE identity_id = ?
          AND deleted_at IS NULL
          AND archived_at IS NULL
          AND read_at IS NULL`,
      [now, now, identityId],
    );
  }
}
