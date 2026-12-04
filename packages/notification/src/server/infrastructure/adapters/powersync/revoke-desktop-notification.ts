import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';

/** Revoke only device-local worker state; the caller owns the write transaction. */
export async function revokeDesktopNotification(
  tx: IElectronDatabaseTransaction,
  input: { identityId: string; idempotencyKey: string; at: number },
): Promise<string | null> {
  const { identityId, idempotencyKey } = input;
  const stamp = new Date(input.at).toISOString();
  await tx.execute(
    `UPDATE routine_local_notification_requested_outbox SET status = 'cancelled', updated_at = ?, dispatched_at = ?,
        owner_token = NULL, claim_id = NULL, lease_expires_at = NULL
      WHERE identity_id = ? AND idempotency_key = ? AND status IN ('pending', 'running', 'retryable')`,
    [stamp, stamp, identityId, idempotencyKey],
  );
  const fact = await tx.getOptional<{ id: string }>(
    'SELECT id FROM routine_local_notifications WHERE identity_id = ? AND idempotency_key = ?',
    [identityId, idempotencyKey],
  );
  if (!fact) return null;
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
  return fact.id;
}
