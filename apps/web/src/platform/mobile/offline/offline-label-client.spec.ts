import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeLabel } from './compose-label';
import { boundIdentity } from './offline-context';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const other = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';

function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function setup() {
  const fixture = createPowerSyncSqliteFixture();
  onTestFinished(() => fixture.close());
  let identity = owner;
  let now = 1_700_000_000_000;
  const sync = vi.fn();
  const label = await composeLabel(
    fixture.db,
    { now: () => now },
    boundIdentity(owner, () => identity),
    sync,
  );
  onTestFinished(() => label.dispose());
  return {
    client: label.client,
    dispose: label.dispose,
    sql: fixture.sql,
    sync,
    advanceClock(ms: number) {
      now += ms;
    },
    setIdentity(next: string) {
      identity = next;
    },
  };
}

function collectRelativeImports(entryFile: string): Map<string, string> {
  const visited = new Map<string, string>();
  const stack = [entryFile];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file)) continue;
    const source = readFileSync(file, 'utf8');
    visited.set(file, source);
    const specifiers = source.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g);
    for (const match of specifiers) {
      const targetBase = resolve(dirname(file), match[1]!);
      const candidates = [`${targetBase}.ts`, resolve(targetBase, 'index.ts'), targetBase];
      const resolved = candidates.find((candidate) => existsSync(candidate));
      if (resolved && resolved.endsWith('.ts') && !visited.has(resolved)) {
        stack.push(resolved);
      }
    }
  }
  return visited;
}

it('lists, creates, searches, renames, recolors, and deletes labels with sync callbacks', async () => {
  const { client, sql, sync, advanceClock } = await setup();

  expect(data(await client.listLabels())).toEqual([]);
  expect(sync).not.toHaveBeenCalled();

  const work = data(await client.createLabel({ name: '  ＷＯＲＫ  ', color: '#3B82F6' }));
  expect(work).toEqual({
    id: expect.stringMatching(/^Label_/),
    name: 'WORK',
    color: '#3b82f6',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  });
  expect(Object.keys(work).sort()).toEqual(['color', 'createdAt', 'id', 'name', 'updatedAt']);
  expect(sync).toHaveBeenCalledTimes(1);

  advanceClock(5_000);
  const health = data(await client.createLabel({ name: 'Health' }));
  expect(sync).toHaveBeenCalledTimes(2);

  expect(data(await client.listLabels())).toMatchObject([{ id: health.id }, { id: work.id }]);
  expect(data(await client.listLabels({ search: 'work', limit: 1 }))).toMatchObject([
    { id: work.id, name: 'WORK' },
  ]);
  expect(sync).toHaveBeenCalledTimes(2);

  advanceClock(5_000);
  const renamed = data(await client.updateLabel(work.id, { name: 'Deep Work', color: '#10B981' }));
  expect(renamed).toEqual({
    id: work.id,
    name: 'Deep Work',
    color: '#10b981',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
  });
  expect(sync).toHaveBeenCalledTimes(3);

  advanceClock(1_000);
  const caseOnly = data(await client.updateLabel(work.id, { name: 'deep work' }));
  expect(caseOnly.name).toBe('deep work');
  expect(caseOnly.color).toBe('#10b981');
  expect(sync).toHaveBeenCalledTimes(4);

  expect(data(await client.deleteLabel(health.id))).toEqual({ id: health.id });
  expect(sync).toHaveBeenCalledTimes(5);
  expect(data(await client.listLabels())).toMatchObject([{ id: work.id }]);

  expect(await client.deleteLabel(health.id)).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(sync).toHaveBeenCalledTimes(5);
  expect(sql.prepare('SELECT id FROM labels').all()).toEqual([{ id: work.id }]);
});

it('rejects duplicate names on create and rename without writing or requesting sync', async () => {
  const { client, sql, sync } = await setup();

  const work = data(await client.createLabel({ name: 'Work' }));
  const health = data(await client.createLabel({ name: 'Health' }));
  expect(sync).toHaveBeenCalledTimes(2);

  expect(await client.createLabel({ name: ' ｗｏｒｋ ' })).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT' },
  });
  expect(await client.updateLabel(health.id, { name: 'WORK' })).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT' },
  });
  expect(sync).toHaveBeenCalledTimes(2);
  expect(sql.prepare('SELECT id, normalized_name FROM labels ORDER BY id').all()).toEqual(
    [
      { id: health.id, normalized_name: 'health' },
      { id: work.id, normalized_name: 'work' },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
});

it('rejects invalid inputs and foreign or missing rows without requesting sync', async () => {
  const { client, sql, sync } = await setup();
  sql
    .prepare(
      `INSERT INTO labels(id, identity_id, name, normalized_name, color, created_at, updated_at)
       VALUES ('foreign-label', ?, 'Foreign', 'foreign', NULL, '2026-10-29T00:00:00.000Z', '2026-10-29T00:00:00.000Z')`,
    )
    .run(other);

  expect(await client.createLabel({ name: '   ' })).toMatchObject({
    ok: false,
    error: { code: 'VALIDATION_ERROR' },
  });
  expect(await client.createLabel({ name: 'Bad', color: 'red' as `#${string}` })).toMatchObject({
    ok: false,
    error: { code: 'VALIDATION_ERROR' },
  });
  expect(await client.updateLabel('foreign-label', { name: 'Steal' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(await client.deleteLabel('foreign-label')).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(await client.updateLabel('   ', { name: 'Blank' })).toMatchObject({
    ok: false,
    error: { code: 'VALIDATION_ERROR' },
  });
  expect(await client.deleteLabel('   ')).toMatchObject({
    ok: false,
    error: { code: 'VALIDATION_ERROR' },
  });
  expect(sync).not.toHaveBeenCalled();
  expect(sql.prepare('SELECT name FROM labels WHERE id = ?').get('foreign-label')).toEqual({
    name: 'Foreign',
  });
});

it('rejects reads and writes for empty, switched, and disposed identities', async () => {
  const { client, dispose, setIdentity, sync } = await setup();
  const created = data(await client.createLabel({ name: 'Work' }));
  expect(sync).toHaveBeenCalledTimes(1);

  for (const identity of ['', '   ', other]) {
    setIdentity(identity);
    expect(await client.listLabels()).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
    expect(await client.createLabel({ name: 'Denied' })).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.updateLabel(created.id, { name: 'Denied' })).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
    expect(await client.deleteLabel(created.id)).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED' },
    });
  }

  setIdentity(owner);
  dispose();
  expect(await client.listLabels()).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
  expect(await client.createLabel({ name: 'AfterDispose' })).toMatchObject({
    ok: false,
    error: { code: 'UNAUTHORIZED' },
  });
  expect(sync).toHaveBeenCalledTimes(1);
});

it('keeps the mobile label entry free of Prisma, Express, and Node-only dependencies', () => {
  const entryFile = resolve(
    import.meta.dirname,
    '../../../../../../packages/label/src/mobile/index.ts',
  );
  const sources = collectRelativeImports(entryFile);
  expect(sources.size).toBeGreaterThanOrEqual(4);
  for (const [file, source] of sources) {
    expect(source, file).not.toMatch(/from\s+['"]@memoflow\/database/);
    expect(source, file).not.toMatch(/from\s+['"]@prisma\//);
    expect(source, file).not.toMatch(/from\s+['"]prisma\//);
    expect(source, file).not.toMatch(/from\s+['"]express['"]/);
    expect(source, file).not.toMatch(/from\s+['"]node:/);
    expect(source, file).not.toMatch(/prisma-label\.repository/);
  }
});
