import type { ProfileAvatarCloudSyncState } from '@memoflow/desktop-contracts';

/**
 * The active Profile's cloud-avatar delivery state (Issue #1368 finding 06).
 *
 * The row is local-only and lives in the Profile database, so it survives a
 * restart and stays readable while the Profile is closed. The offline-change
 * guard counts `pending = 1` here exactly like a queued CRUD row.
 */
const AVATAR_SYNC_STATE_ID = 'current';

interface AvatarSyncStateRow {
  owner_id: string;
  pending: number;
  pending_revision: number;
  last_synced_at: number | null;
  last_aligned_at: number | null;
}

export interface AvatarSyncStateReader {
  getAll<T>(sql: string, parameters?: unknown[]): Promise<T[]>;
}

export interface AvatarSyncStateWriter {
  writeTransaction<T>(callback: (tx: AvatarSyncStateTransaction) => Promise<T>): Promise<T>;
}

interface AvatarSyncStateTransaction {
  getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null>;
  execute(sql: string, parameters?: unknown[]): Promise<unknown>;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function readProfileAvatarSyncState(
  db: AvatarSyncStateReader,
  ownerId: string,
): Promise<ProfileAvatarCloudSyncState | null> {
  const [row] = await db.getAll<AvatarSyncStateRow>(
    `SELECT owner_id, pending, pending_revision, last_synced_at, last_aligned_at
     FROM account_profile_avatar_sync
     WHERE id = ?
     LIMIT 1`,
    [AVATAR_SYNC_STATE_ID],
  );
  if (!row) return null;
  if (row.owner_id !== ownerId) throw new Error('AVATAR_OWNER_CHANGED');
  return {
    lastSyncedAt: finiteNumber(row.last_synced_at),
    pending: row.pending === 1,
    pendingRevision: Math.max(0, Math.trunc(finiteNumber(row.pending_revision) ?? 0)),
    lastAlignedAt: finiteNumber(row.last_aligned_at),
  };
}

export async function writeProfileAvatarSyncState(
  db: AvatarSyncStateWriter,
  ownerId: string,
  state: ProfileAvatarCloudSyncState,
): Promise<void> {
  const values = [
    ownerId,
    state.pending ? 1 : 0,
    state.pendingRevision,
    state.lastSyncedAt,
    state.lastAlignedAt,
  ];
  await db.writeTransaction(async (tx) => {
    const current = await tx.getOptional<{ owner_id: string }>(
      `SELECT owner_id FROM account_profile_avatar_sync WHERE id = ? LIMIT 1`,
      [AVATAR_SYNC_STATE_ID],
    );
    if (current) {
      if (current.owner_id !== ownerId) throw new Error('AVATAR_OWNER_CHANGED');
      await tx.execute(
        `UPDATE account_profile_avatar_sync
         SET owner_id = ?, pending = ?, pending_revision = ?, last_synced_at = ?, last_aligned_at = ?
         WHERE id = ?`,
        [...values, AVATAR_SYNC_STATE_ID],
      );
      return;
    }
    await tx.execute(
      `INSERT INTO account_profile_avatar_sync
         (id, owner_id, pending, pending_revision, last_synced_at, last_aligned_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [AVATAR_SYNC_STATE_ID, ...values],
    );
  });
}
