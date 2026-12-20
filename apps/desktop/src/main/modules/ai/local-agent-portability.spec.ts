import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { LocalAgentRepository } from '@memoflow/ai';
import { inspectProfileSource } from '../../profile/profile-source-inventory';

it('blocks the native Agent connection from a V3 copy and retains a guest containing local Agent data', async () => {
  const f = createPowerSyncSqliteFixture();
  const root = await mkdtemp(join(tmpdir(), 'memoflow-byoa-portable-'));
  try {
    const store = new LocalAgentRepository(f.db);
    const connection = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Local',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
    });
    // Seed opaque legacy rows without reviving the old conversation runtime.
    for (const table of ['ai_local_conversations', 'ai_local_conversation_items']) {
      await f.db.execute(`INSERT INTO ${table} (id, identity_id, record_json) VALUES (?, ?, ?)`, [
        'legacy',
        'owner',
        '{}',
      ]);
    }
    const inventory = await inspectProfileSource(f.db, root);
    // T3 owns the new history: the retired local conversation tables are
    // skipped, while the native Agent connection stays unsupported user data.
    expect(inventory.blockers).toContainEqual({
      capability: 'local-source',
      reason: 'unsupported_user_data',
      field: 'ai_local_agent_connections',
    });
    for (const field of ['ai_local_conversations', 'ai_local_conversation_items']) {
      expect(inventory.blockers).not.toContainEqual({
        capability: 'local-source',
        reason: 'unsupported_user_data',
        field,
      });
    }
    expect(await store.getConnection('owner', connection.id)).toEqual(connection);
  } finally {
    f.close();
    await rm(root, { recursive: true, force: true });
  }
});
