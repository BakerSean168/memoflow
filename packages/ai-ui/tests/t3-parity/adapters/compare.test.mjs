import { resolve, join } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'vitest';
import assert from 'node:assert/strict';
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
