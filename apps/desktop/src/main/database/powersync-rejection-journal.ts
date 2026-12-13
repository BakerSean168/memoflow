/**
 * Durable journal for uploads the server refused but the client must not
 * retry blindly: stale row versions and permanently invalid local
 * transactions. Both write the same local table so failure evidence survives
 * a restart instead of becoming a second logging channel.
 */
export interface SyncRejectionJournalEntry {
  readonly identityId: string;
  readonly tableName: string;
  readonly rowId: string;
  readonly reason: 'stale_version' | 'row_missing' | 'permanent_rejection';
  readonly payload: string;
  readonly incomingVersion?: number | null;
  readonly currentVersion?: number | null;
}

interface SqlExecutor {
  execute(sql: string, parameters?: unknown[]): Promise<unknown>;
}

export async function appendSyncRejection(
  tx: SqlExecutor,
  entry: SyncRejectionJournalEntry,
): Promise<void> {
  await tx.execute(`CREATE TABLE IF NOT EXISTS desktop_sync_row_conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL,
    table_name TEXT NOT NULL,
    row_id TEXT NOT NULL,
    incoming_version INTEGER,
    current_version INTEGER,
    reason TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await tx.execute(
    `INSERT INTO desktop_sync_row_conflicts
      (identity_id, table_name, row_id, incoming_version, current_version, reason, payload, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.identityId,
      entry.tableName,
      entry.rowId,
      entry.incomingVersion ?? null,
      entry.currentVersion ?? null,
      entry.reason,
      entry.payload,
      new Date().toISOString(),
    ],
  );
}
