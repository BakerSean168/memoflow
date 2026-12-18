#!/usr/bin/env node
/**
 * Re-records `expected` in the PR dispatch matrix fixture from a real Nx replay.
 *
 * The replay itself is the source of truth: this script never invents counts.
 * It calls `replayCiMatrix({ check: false })`, which computes the same plan the
 * PR workflow derives, and writes the observed `full` / `targets` / `jobs` /
 * `serverShards` back onto each case.
 *
 * Usage: node tools/ci-cd-platform/rerecord-pr-dispatch-matrix.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import { replayCiMatrix } from './replay-ci-matrix.mjs';

const FIXTURE = new URL('./__tests__/fixtures/pr-dispatch-matrix.json', import.meta.url);
const fixture = JSON.parse(await readFile(FIXTURE, 'utf8'));
const results = await replayCiMatrix({ check: false });

const byId = new Map(results.map((result) => [result.id, result.actual]));
let updated = 0;
for (const entry of fixture.cases) {
  const actual = byId.get(entry.id);
  if (!actual) throw new Error(`replay produced no result for case ${entry.id}`);
  if (JSON.stringify(actual) !== JSON.stringify(entry.expected)) {
    entry.expected = actual;
    updated += 1;
  }
}

await writeFile(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`[pr-dispatch-matrix] ${fixture.cases.length} cases re-recorded, ${updated} changed`);
