import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readLegacyLocalAccounts,
  restoreLegacyLocalAccounts,
} from './legacy-local-account-migration';

describe('legacy local Account migration', () => {
  let root: string | null = null;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = null;
  });

  function createDatabase(tables: readonly string[]): string {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-legacy-account-'));
    const file = path.join(root, 'powersync.sqlite');
    const db = new Database(file);
    for (const table of tables)
      db.exec(`CREATE TABLE "${table}"(id TEXT PRIMARY KEY NOT NULL, data TEXT)`);
    db.prepare('INSERT INTO "ps_data__accounts" (id, data) VALUES (?, ?)').run(
      'identity-1',
      JSON.stringify({ status: 'Active', profile: '{"nickname":"Kept"}' }),
    );
    db.close();
    return file;
  }

  it('captures synced Account rows before the local-only migration', () => {
    const file = createDatabase(['ps_data__accounts']);
    expect(readLegacyLocalAccounts(file)).toEqual([
      {
        id: 'identity-1',
        data: JSON.stringify({ status: 'Active', profile: '{"nickname":"Kept"}' }),
      },
    ]);
  });

  it('still captures rows when a crash left the local table created but unrestored', () => {
    const file = createDatabase(['ps_data__accounts', 'ps_data_local__accounts']);
    expect(readLegacyLocalAccounts(file)).toEqual([
      {
        id: 'identity-1',
        data: JSON.stringify({ status: 'Active', profile: '{"nickname":"Kept"}' }),
      },
    ]);
  });

  it('restores captured rows into the local-only table', async () => {
    const execute = vi.fn(async () => undefined);
    await restoreLegacyLocalAccounts({ execute }, [
      { id: 'identity-1', data: '{"status":"Active"}' },
    ]);
    expect(execute).toHaveBeenCalledWith(
      'INSERT OR IGNORE INTO ps_data_local__accounts (id, data) VALUES (?, ?)',
      ['identity-1', '{"status":"Active"}'],
    );
  });
});
