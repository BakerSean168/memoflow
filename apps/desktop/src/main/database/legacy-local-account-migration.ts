import Database from 'better-sqlite3';

/** A row previously stored in the synced `ps_data__accounts` table. */
export interface LegacyLocalAccountRow {
  id: string;
  data: string;
}

/**
 * Read Account rows written before `accounts` became a local-only table.
 *
 * PowerSync migrates the synced table to `ps_data_local__accounts` on open but
 * does not carry its rows across. Capture them first so the device keeps its
 * local profile instead of recreating it from the registry display name.
 */
export function readLegacyLocalAccounts(dbPath: string): LegacyLocalAccountRow[] {
  let connection: Database.Database | null = null;
  try {
    connection = new Database(dbPath, { readonly: true, fileMustExist: true });
    const objects = connection
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .all('ps_data__accounts') as Array<{ name: string }>;
    // No legacy table: fresh database or migration already finished and
    // PowerSync dropped the synced table. The local table merely existing
    // does NOT prove completion — a crash after PowerSync created it but
    // before restore ran would otherwise discard the old profile. Capture
    // whenever the legacy table survives; restore is INSERT OR IGNORE, so
    // re-running after a partial restore never overwrites local rows.
    if (objects.length === 0) return [];
    return connection
      .prepare('SELECT id, data FROM ps_data__accounts')
      .all() as LegacyLocalAccountRow[];
  } catch {
    // A missing, unreadable or not-yet-created database has no legacy rows.
    return [];
  } finally {
    connection?.close();
  }
}

/** Restore captured rows into the local-only Account table after migration. */
export async function restoreLegacyLocalAccounts(
  db: { execute(sql: string, parameters?: unknown[]): Promise<unknown> },
  rows: readonly LegacyLocalAccountRow[],
): Promise<void> {
  for (const row of rows) {
    await db.execute('INSERT OR IGNORE INTO ps_data_local__accounts (id, data) VALUES (?, ?)', [
      row.id,
      row.data,
    ]);
  }
}
