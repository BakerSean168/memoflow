import { derivePrefixedId } from '@memoflow/utils/shared';
import { decodeIsoInstant, encodeIsoInstant, sqliteIsoInstantMsExpr } from '@memoflow/time';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { NotificationInteractionDTO } from '@memoflow/notification-contracts';
import type {
  INotificationInteractionRepository,
  RecordNotificationInteractionInput,
} from '../../../domain/repositories/i-notification-interaction-repository';

interface InteractionRow {
  id: string;
  idempotency_key: string;
  identity_id: string;
  notification_id: string;
  action_key: string;
  action_kind: string;
  occurred_at: string;
  command_receipt_id: string | null;
  outcome: string;
  correlation_id: string | null;
  causation_id: string | null;
}

function toDTO(row: InteractionRow): NotificationInteractionDTO {
  return {
    id: row.id as NotificationInteractionDTO['id'],
    idempotencyKey: row.idempotency_key,
    identityId: row.identity_id as NotificationInteractionDTO['identityId'],
    notificationId: row.notification_id as NotificationInteractionDTO['notificationId'],
    actionKey: row.action_key,
    actionKind: row.action_kind as NotificationInteractionDTO['actionKind'],
    occurredAt: decodeIsoInstant(row.occurred_at),
    commandReceiptId: row.command_receipt_id,
    outcome: row.outcome as NotificationInteractionDTO['outcome'],
    correlationId: row.correlation_id,
    causationId: row.causation_id,
  };
}

export class NotificationInteractionPowerSyncRepository implements INotificationInteractionRepository {
  constructor(
    private readonly db: IElectronDatabase,
    private readonly scope: 'shared' | 'desktop-local' = 'shared',
  ) {}

  private get table() {
    return this.scope === 'desktop-local'
      ? 'notification_desktop_interactions'
      : 'notification_interactions';
  }

  async record(input: RecordNotificationInteractionInput): Promise<NotificationInteractionDTO> {
    return this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional<InteractionRow>(
        `SELECT * FROM ${this.table} WHERE idempotency_key = ? LIMIT 1`,
        [input.idempotencyKey],
      );
      if (existing) {
        if (
          existing.identity_id !== input.identityId ||
          existing.notification_id !== input.notificationId
        ) {
          throw new Error(
            'Notification interaction idempotency key is already owned by another fact',
          );
        }
        // Retry the SAME logical owner command after a transient failure.
        // Accepted receipts are immutable and can never be downgraded.
        if (existing.outcome !== 'accepted' && input.outcome === 'accepted') {
          await tx.execute(
            `UPDATE ${this.table} SET outcome = ?, occurred_at = ?, command_receipt_id = ?
             WHERE id = ? AND identity_id = ? AND notification_id = ? AND outcome != 'accepted'`,
            [
              'accepted',
              encodeIsoInstant(input.occurredAt),
              input.commandReceiptId ?? null,
              existing.id,
              input.identityId,
              input.notificationId,
            ],
          );
          return toDTO(
            await tx.get<InteractionRow>(`SELECT * FROM ${this.table} WHERE id = ? LIMIT 1`, [
              existing.id,
            ]),
          );
        }
        return toDTO(existing);
      }

      const id = derivePrefixedId('NotificationInteraction', [
        input.identityId,
        input.idempotencyKey,
      ]);
      await tx.execute(
        `INSERT INTO ${this.table} (
          id, idempotency_key, identity_id, notification_id, action_key, action_kind,
          occurred_at, command_receipt_id, outcome, correlation_id, causation_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.idempotencyKey,
          input.identityId,
          input.notificationId,
          input.actionKey,
          input.actionKind,
          encodeIsoInstant(input.occurredAt),
          input.commandReceiptId ?? null,
          input.outcome,
          input.correlationId ?? null,
          input.causationId ?? null,
        ],
      );
      const inserted = await tx.get<InteractionRow>(
        `SELECT * FROM ${this.table} WHERE id = ? LIMIT 1`,
        [id],
      );
      return toDTO(inserted);
    });
  }

  async findByIdempotencyKey(
    identityId: string,
    idempotencyKey: string,
  ): Promise<NotificationInteractionDTO | null> {
    const row = await this.db.getOptional<InteractionRow>(
      `SELECT * FROM ${this.table} WHERE identity_id = ? AND idempotency_key = ? LIMIT 1`,
      [identityId, idempotencyKey],
    );
    return row ? toDTO(row) : null;
  }

  async listByNotification(
    identityId: string,
    notificationId: string,
  ): Promise<NotificationInteractionDTO[]> {
    const rows = await this.db.getAll<InteractionRow>(
      `SELECT * FROM ${this.table} WHERE identity_id = ? AND notification_id = ? ORDER BY ${sqliteIsoInstantMsExpr('occurred_at')} ASC`,
      [identityId, notificationId],
    );
    return rows.map(toDTO);
  }

  async listByNotifications(
    identityId: string,
    notificationIds: readonly string[],
  ): Promise<NotificationInteractionDTO[]> {
    const ids = [...new Set(notificationIds)];
    const interactions: NotificationInteractionDTO[] = [];
    // Identity-wide attention reads can exceed SQLite's bind-variable limit.
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const placeholders = batch.map(() => '?').join(', ');
      const rows = await this.db.getAll<InteractionRow>(
        `SELECT * FROM ${this.table}
         WHERE identity_id = ? AND notification_id IN (${placeholders})
         ORDER BY ${sqliteIsoInstantMsExpr('occurred_at')} ASC`,
        [identityId, ...batch],
      );
      interactions.push(...rows.map(toDTO));
    }
    return interactions.sort((a, b) => a.occurredAt - b.occurredAt);
  }
}
