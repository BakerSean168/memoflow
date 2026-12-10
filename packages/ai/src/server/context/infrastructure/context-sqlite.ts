import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ContextServiceError } from '../application/platform-context-service';

type Statement = { sql: string; args: SQLInputValue[] };

function isBusy(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('errcode' in error)) return false;
  const code = Number(error.errcode) & 0xff;
  return code === 5 || code === 6; // SQLITE_BUSY / SQLITE_LOCKED, including extended codes.
}

/** File-local SQLite only. The connection belongs to one context service, not a pool.
 * Native Node SQLite has a deterministic close on Windows, unlike the libSQL
 * client observed retaining file handles even after a completed query and close.
 */
export class ContextSqlite {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(file: string | URL) {
    this.db = new DatabaseSync(typeof file === 'string' ? file : fileURLToPath(file));
    // Do not synchronously block the Electron main thread behind another writer.
    this.db.exec('PRAGMA busy_timeout = 0');
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  select(statement: Statement) {
    return this.db.prepare(statement.sql).all(...statement.args);
  }

  batch(statements: Statement[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { sql, args } of statements) this.db.prepare(sql).run(...args);
      this.db.exec('COMMIT');
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  /** Separate lock database holds an OS-released SQLite write lock across
   * asynchronous Markdown I/O and the atomic index update.
   */
  async withWriterLock<T>(work: () => Promise<T>): Promise<T> {
    try {
      this.db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (isBusy(error)) throw new ContextServiceError('CONFLICT');
      throw error;
    }
    try {
      const result = await work();
      this.db.exec('COMMIT');
      return result;
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
