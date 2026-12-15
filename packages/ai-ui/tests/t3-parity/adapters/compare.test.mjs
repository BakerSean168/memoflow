import { resolve, join } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { baseline, compareSources, inspectCheckout } from './byoa-drift.mjs';
import { firstDifference } from './compare.mjs';
const expected = resolve(import.meta.dirname, '../expected');
const captures = readdirSync(expected).flatMap((file) => {
  const value = JSON.parse(readFileSync(join(expected, file), 'utf8'));
  return Array.isArray(value) ? value : [value];
});
const reasoning = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dirname,
      '../../../../ai/src/server/local-agent/__fixtures__/reasoning-completed.json',
    ),
    'utf8',
  ),
);
for (const mutation of ['fold', 'ordinal', 'summaryIndex', 'tool label']) {
  test(`oracle comparator detects injected ${mutation} corruption`, () => {
    const source = mutation === 'ordinal' || mutation === 'summaryIndex' ? reasoning : captures;
    const candidate = structuredClone(source);
    assert.equal(firstDifference(source, candidate), null);
    if (mutation === 'ordinal') candidate.items[1].ordinal = candidate.items[0].ordinal;
    if (mutation === 'summaryIndex')
      candidate.items[1].id = candidate.items[1].id.replace('%2C1%5D', '%2C0%5D');
    if (mutation === 'fold')
      candidate
        .find((c) => c.rows.some((r) => r.kind === 'turn-fold'))
        .rows.find((r) => r.kind === 'turn-fold').label = 'BROKEN FOLD';
    if (mutation === 'tool label')
      candidate
        .find((c) => c.rows.some((r) => r.groupedEntries?.length))
        .rows.find((r) => r.groupedEntries?.length).groupedEntries[0].label = 'BROKEN LABEL';
    assert.notEqual(firstDifference(source, candidate), null);
  });
}

test('BYOA references retain a unique source, local boundary and test', () => {
  const root = resolve(import.meta.dirname, '../../../../..');
  const { sources } = baseline;
  assert.match(baseline.upstreamSha, /^[a-f0-9]{40}$/);
  assert.equal(new Set(sources.map((s) => s.path)).size, sources.length);
  assert.deepEqual(
    new Set(sources.map((s) => s.group)),
    new Set(['chat', 'maintenance', 'instance']),
  );
  for (const source of sources) {
    assert.match(source.blob, /^[a-f0-9]{40}$/);
    assert.ok(source.symbol.length > 0);
    for (const path of [source.local, source.test])
      assert.ok(readFileSync(join(root, path)).length > 0, path);
  }
});
test('BYOA drift distinguishes changed bytes, missing paths and symlinks without reading worktree code', () => {
  const [a, b, c] = baseline.sources;
  const row = ({ path, blob }, mode = '100644') => mode + ' blob ' + blob + '\t' + path + '\0';
  assert.deepEqual(compareSources(baseline.sources.map((s) => row(s)).join('')), []);
  const drift = compareSources(row({ ...a, blob: 'a'.repeat(40) }) + row(c, '120000'), [a, b, c]);
  assert.deepEqual(
    drift.map((d) => [d.path, d.reason]),
    [
      [a.path, 'changed'],
      [b.path, 'missing'],
      [c.path, 'type-or-mode'],
    ],
  );
  for (const ref of ['', '--help', 'a..b', 'HEAD:path'])
    assert.throws(() => inspectCheckout('.', ref), /explicit/);
});
