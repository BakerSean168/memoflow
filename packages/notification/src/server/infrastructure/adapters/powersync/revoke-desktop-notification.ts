import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { encodeIsoInstant } from '@memoflow/time';

/** Revoke only device-local worker state; the caller owns the write transaction. */
export async function revokeDesktopNotification(
  tx: IElectronDatabaseTransaction,
  input: { identityId: string; idempotencyKey: string; at: number },
): Promise<string | null> {
  const { identityId, idempotencyKey } = input;
  const retryPattern = `${idempotencyKey}:retry:%`;
  const snoozePattern = `${idempotencyKey}:snooze:%`;
  const stamp = encodeIsoInstant(input.at);
  await tx.execute(
    `UPDATE routine_local_notification_requested_outbox SET status = 'cancelled', updated_at = ?, dispatched_at = ?,
        owner_token = NULL, claim_id = NULL, lease_expires_at = NULL
      WHERE identity_id = ?
        AND (idempotency_key = ? OR idempotency_key LIKE ? OR idempotency_key LIKE ?)
        AND status IN ('pending', 'running', 'retryable')`,
    [stamp, stamp, identityId, idempotencyKey, retryPattern, snoozePattern],
  );
  const facts = await tx.getAll<{ id: string; idempotency_key: string }>(
    `SELECT id, idempotency_key FROM routine_local_notifications
      WHERE identity_id = ?
        AND (idempotency_key = ? OR idempotency_key LIKE ? OR idempotency_key LIKE ?)`,
    [identityId, idempotencyKey, retryPattern, snoozePattern],
  );
  if (facts.length === 0) return null;
  for (const fact of facts) {
    await tx.execute(
      `UPDATE routine_local_notification_dispatch_outbox
           SET status = 'cancelled', updated_at = ?, finished_at = ?,
               owner_token = NULL, claim_id = NULL, lease_expires_at = NULL
         WHERE identity_id = ? AND notification_id = ? AND status IN ('pending', 'running', 'retryable')`,
      [stamp, stamp, identityId, fact.id],
    );
    await tx.execute(
      'UPDATE routine_local_notifications SET deleted_at = ?, updated_at = ? WHERE identity_id = ? AND id = ? AND deleted_at IS NULL',
      [stamp, stamp, identityId, fact.id],
    );
  }
  return facts.find((fact) => fact.idempotency_key === idempotencyKey)?.id ?? facts[0].id;
}
