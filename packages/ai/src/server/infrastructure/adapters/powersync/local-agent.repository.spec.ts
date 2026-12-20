import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalAgentSqlite } from '../../../../testing/local-agent-sqlite';
import { LocalAgentRepository } from './local-agent.repository';

const databases: ReturnType<typeof createLocalAgentSqlite>[] = [];
function database() {
  const db = createLocalAgentSqlite();
  databases.push(db);
  return db;
}
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
});

describe('local Agent persistence with real SQLite', () => {
  const input = {
    driver: 'codex' as const,
    name: 'Codex',
    executablePath: '/bin/codex',
    enabled: true,
    writeScopes: [],
  };
  it('persists unique immutable slugs per owner and preserves old records', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const legacy = await store.createConnection('owner-a', input);
    const named = await store.createConnection('owner-a', {
      ...input,
      instanceSlug: 'personal-codex',
      accentColor: '#6469da',
    });
    await expect(
      store.createConnection('owner-a', { ...input, instanceSlug: 'personal-codex' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      store.createConnection('owner-b', { ...input, instanceSlug: 'personal-codex' }),
    ).resolves.toMatchObject({ instanceSlug: 'personal-codex' });
    await expect(
      store.updateConnection('owner-a', legacy.id, 1, { ...input, instanceSlug: 'personal-codex' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      store.updateConnection('owner-a', named.id, 1, { ...input, instanceSlug: 'renamed-id' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const updated = await store.updateConnection('owner-a', named.id, 1, {
      ...input,
      name: 'Renamed',
    });
    expect(updated).toMatchObject({
      instanceSlug: 'personal-codex',
      accentColor: '#6469da',
      revision: 2,
    });
    expect(await new LocalAgentRepository(db).getConnection('owner-a', named.id)).toEqual(updated);
    expect(await store.getConnection('owner-a', legacy.id)).toEqual(legacy);
  });
  it('isolates connections by identity and rejects stale connection edits', async () => {
    const store = new LocalAgentRepository(database());
    const saved = await store.createConnection('owner-a', input);
    expect(await store.listConnections('owner-b')).toEqual([]);
    await expect(store.getConnection('owner-b', saved.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const updated = await store.updateConnection('owner-a', saved.id, saved.revision, {
      ...input,
      name: 'Renamed',
    });
    expect(updated.revision).toBe(2);
    await expect(
      store.updateConnection('owner-a', saved.id, saved.revision, input),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
