import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  NotificationChannelType,
  NotificationSyncEventSchema,
  type NotificationSyncEvent,
} from '@memoflow/notification-contracts';
import {
  buildIdempotencyKeyString,
  parseIdempotencyKeyString,
} from '@memoflow/reliable-messaging-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { createLogger } from '@memoflow/utils/logger';
import { revokeDesktopNotification } from './revoke-desktop-notification';
import { NotificationRequestedPowerSyncWriterAdapter } from './notification-requested-writer.powersync.adapter';

const logger = createLogger('DesktopNotificationSyncIntake');
const scopeSource = 'notification-desktop-sync';

interface EventRow {
  identity_id: string;
  request_id: string;
  kind: string;
  event_json: string;
  stream_position: number | null;
}

function decode(row: EventRow): NotificationSyncEvent {
  const event = NotificationSyncEventSchema.parse(JSON.parse(row.event_json));
  if (
    event.requestId !== row.request_id ||
    event.identityId !== row.identity_id ||
    event.kind !== row.kind
  ) {
    throw new Error('Notification event columns disagree with its immutable payload');
  }
  return event;
}

function messageKey(identityId: string, requestId: string) {
  return buildIdempotencyKeyString({ identityId, source: scopeSource, occurrenceKey: requestId });
}

const consumeId = (identityId: string, requestId: string) =>
  derivePrefixedId('DesktopNotificationSync', [identityId, requestId]);

type DesktopRequestContext = {
  readonly scope: 'desktop-local';
  readonly requestId: string;
  readonly businessKey: string;
  readonly source: string;
  readonly sourceRevision: string;
};

export interface DesktopNotificationSyncIntake {
  subscribe(wake: () => void): () => void;
  reconcile(): Promise<void>;
  inspect(
    identityId: string,
    factKey: string,
  ): Promise<{ allowed: boolean; context?: DesktopRequestContext }>;
}

export function createDesktopNotificationSyncIntake(
  db: IElectronDatabase,
  options: { identityId: string; clock?: () => Date },
): DesktopNotificationSyncIntake {
  const identityId = options.identityId;
  const clock = options.clock ?? (() => new Date());
  const writer = new NotificationRequestedPowerSyncWriterAdapter(db, 'desktop-local');

  async function boundary(reader: Pick<IElectronDatabaseTransaction, 'getOptional'>) {
    const row = await reader.getOptional<{ watermark: number; protocol_version: number }>(
      "SELECT watermark, protocol_version FROM notification_desktop_cutovers WHERE id = ? AND mode = 'desktop-local'",
      [identityId],
    );
    return row?.protocol_version === 1 && Number.isSafeInteger(row.watermark) && row.watermark >= 0
      ? row.watermark
      : null;
  }

  async function isRetiredReminder(
    reader: Pick<IElectronDatabaseTransaction, 'getOptional'>,
    event: NotificationSyncEvent,
    position: number,
  ) {
    if (event.kind !== 'requested') return false;
    const { source, workflowKey, occurrenceKey } = event.envelope;
    const task =
      source === 'task' &&
      workflowKey === 'task.reminder' &&
      !occurrenceKey.startsWith('TaskReminder_');
    const goal =
      source === 'goal-reminder' &&
      workflowKey === 'goal.reminder' &&
      !occurrenceKey.startsWith('GoalReminder_');
    if (!task && !goal) return false;
    const retired = await reader.getOptional<{ active: number; resume: number | null }>(
      task
        ? 'SELECT task_reminders_local AS active, task_reminder_resume_watermark AS resume FROM notification_desktop_cutovers WHERE id = ? AND task_reminder_cutover_at IS NOT NULL'
        : 'SELECT goal_reminders_local AS active, goal_reminder_resume_watermark AS resume FROM notification_desktop_cutovers WHERE id = ? AND goal_reminder_cutover_at IS NOT NULL',
      [identityId],
    );
    return (
      retired !== null &&
      (retired.active === 1 || retired.resume === null || position <= retired.resume)
    );
  }

  async function storeReceipt(
    tx: IElectronDatabaseTransaction,
    requestId: string,
    state:
      | 'queued'
      | 'cancelled'
      | 'expired'
      | 'legacy-history'
      | 'web-only'
      | 'invalid-request'
      | 'invalid-cancellation',
  ) {
    const id = consumeId(identityId, requestId);
    const existing = await tx.getOptional<{ id: string }>(
      'SELECT id FROM notification_desktop_sync_receipts WHERE id = ?',
      [id],
    );
    if (existing) {
      await tx.execute('UPDATE notification_desktop_sync_receipts SET state = ? WHERE id = ?', [
        state,
        id,
      ]);
    } else {
      await tx.execute(
        'INSERT INTO notification_desktop_sync_receipts (id, identity_id, request_id, state) VALUES (?, ?, ?, ?)',
        [id, identityId, requestId, state],
      );
    }
  }

  async function reconcile(): Promise<void> {
    // Downloaded cancellations always win, even if they arrived before the request.
    // Lookup receipts by logical request rather than trusting a download cursor.
    if ((await boundary(db)) === null) return;
    const events = await db.getAll<EventRow>(
      `
      SELECT e.identity_id, e.request_id, e.kind, e.event_json, e.stream_position FROM notification_sync_events e
      LEFT JOIN notification_desktop_sync_receipts r
        ON r.identity_id = e.identity_id AND r.request_id = e.request_id
      WHERE e.identity_id = ? AND (
        r.id IS NULL OR (e.kind = 'cancelled' AND r.state NOT IN ('cancelled', 'invalid-cancellation'))
      )
      ORDER BY CASE e.kind WHEN 'cancelled' THEN 0 ELSE 1 END, e.id
      LIMIT 100
    `,
      [identityId],
    );
    for (const row of events) {
      let event: NotificationSyncEvent;
      try {
        event = decode(row);
      } catch (error) {
        logger.warn('Reject invalid immutable notification event', {
          requestId: row.request_id,
          kind: row.kind,
          error,
        });
        await db.writeTransaction((tx) =>
          storeReceipt(
            tx,
            row.request_id,
            row.kind === 'cancelled' ? 'invalid-cancellation' : 'invalid-request',
          ),
        );
        continue;
      }
      await db.writeTransaction(async (tx) => {
        const watermark = await boundary(tx);
        if (watermark === null) return;
        const id = consumeId(identityId, event.requestId);
        const receipt = await tx.getOptional<{ state: string }>(
          'SELECT state FROM notification_desktop_sync_receipts WHERE id = ?',
          [id],
        );
        const key = messageKey(identityId, event.requestId);
        if (event.kind === 'cancelled') {
          if (receipt?.state === 'cancelled') return;
          await revokeDesktopNotification(tx, {
            identityId,
            idempotencyKey: key,
            at: clock().getTime(),
          });
          await storeReceipt(tx, event.requestId, 'cancelled');
          return;
        }
        if (receipt) return;
        const cancelled = await tx.getOptional<{ id: string }>(
          "SELECT id FROM notification_sync_events WHERE identity_id = ? AND request_id = ? AND kind = 'cancelled'",
          [identityId, event.requestId],
        );
        if (cancelled) return; // Next reconcile stores the cancellation tombstone.
        if (typeof row.stream_position !== 'number' || !Number.isSafeInteger(row.stream_position))
          throw new Error('Missing Notification request stream position');
        if (row.stream_position <= watermark)
          return storeReceipt(tx, event.requestId, 'legacy-history');
        if (event.audience === 'web') return storeReceipt(tx, event.requestId, 'web-only');
        if (await isRetiredReminder(tx, event, row.stream_position))
          return storeReceipt(tx, event.requestId, 'legacy-history');
        if (
          event.envelope.expiresAt !== undefined &&
          event.envelope.expiresAt <= clock().getTime()
        ) {
          return storeReceipt(tx, event.requestId, 'expired');
        }
        await writer.enqueueNotificationRequested(
          {
            operationId: id,
            envelope: {
              ...event.envelope,
              source: scopeSource,
              occurrenceKey: event.requestId,
              idempotencyKey: key,
              suggestedChannels: [NotificationChannelType.InApp, NotificationChannelType.Desktop],
            },
          },
          { txClient: tx },
        );
        await storeReceipt(tx, event.requestId, 'queued');
      });
    }
  }

  return {
    reconcile,
    subscribe(wake) {
      const controller = new AbortController();
      const changes = db.watch?.(
        `SELECT e.*, c.mode, c.watermark, c.protocol_version
               FROM notification_sync_events e
               JOIN notification_desktop_cutovers c ON e.identity_id = c.id
               WHERE e.identity_id = ?`,
        [identityId],
        { signal: controller.signal },
      );
      if (changes) {
        void (async () => {
          try {
            for await (const _ of changes) {
              if (controller.signal.aborted) break;
              wake();
            }
          } catch (error) {
            if (!controller.signal.aborted)
              logger.warn('Notification watch stopped; durable tick will reconcile', { error });
          }
        })();
      }
      return () => controller.abort();
    },
    async inspect(owner, factKey) {
      if (owner !== identityId) return { allowed: false };
      const parsed = parseIdempotencyKeyString(factKey);
      if (parsed?.source !== scopeSource) return { allowed: true };
      if (parsed.identityId !== owner) return { allowed: false };
      const watermark = await boundary(db);
      if (watermark === null) return { allowed: false };
      const rows = await db.getAll<EventRow>(
        `
        SELECT identity_id, request_id, kind, event_json, stream_position FROM notification_sync_events
         WHERE identity_id = ? AND request_id = ?
      `,
        [owner, parsed.occurrenceKey],
      );
      const tombstone = await db.getOptional<{ state: string }>(
        'SELECT state FROM notification_desktop_sync_receipts WHERE id = ?',
        [consumeId(owner, parsed.occurrenceKey)],
      );
      if (tombstone?.state !== 'queued' || rows.some((row) => row.kind === 'cancelled'))
        return { allowed: false };
      const requestRow = rows.find((row) => row.kind === 'requested');
      if (
        !requestRow ||
        typeof requestRow.stream_position !== 'number' ||
        !Number.isSafeInteger(requestRow.stream_position) ||
        requestRow.stream_position <= watermark
      )
        return { allowed: false };
      const request = decode(requestRow);
      if (
        request.kind !== 'requested' ||
        request.audience === 'web' ||
        (await isRetiredReminder(db, request, requestRow.stream_position)) ||
        (request.envelope.expiresAt !== undefined &&
          request.envelope.expiresAt <= clock().getTime())
      ) {
        return { allowed: false };
      }
      return {
        allowed: true,
        context: {
          scope: 'desktop-local',
          requestId: request.requestId,
          businessKey: request.businessKey,
          source: request.envelope.source,
          sourceRevision: request.sourceRevision,
        },
      };
    },
  };
}
