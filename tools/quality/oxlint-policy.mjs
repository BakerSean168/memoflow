/**
 * Explicit policy sync guard for Nx's experimental Oxlint JS bridge.
 *
 * `nx-boundary-policy.mjs` is the single source of truth for the module boundary
 * constraints. This guard fails closed when the derived `.oxlintrc.json` blocks
 * drift from it, covering the base rule and every file-scoped override instead
 * of only the first constraint list.
 */
import assert from 'node:assert/strict';
import {
  boundaryAllowOverrides,
  boundaryDisabledFiles,
  boundaryOptionsWithAllow,
  moduleBoundaryOptions,
} from './nx-boundary-policy.mjs';

const RULE = '@nx/enforce-module-boundaries';

const filesKey = (files) => JSON.stringify(files ?? null);

function boundaryOverrides(overrides) {
  return (overrides ?? []).filter((item) => item?.rules && item.rules[RULE] !== undefined);
}

export function assertBoundaryPolicyMatches(
  oxlint,
  policy = { moduleBoundaryOptions, boundaryAllowOverrides, boundaryDisabledFiles },
) {
  const {
    moduleBoundaryOptions: base,
    boundaryAllowOverrides: allowOverrides,
    boundaryDisabledFiles: disabled,
  } = policy;
  assert(
    Array.isArray(base?.depConstraints) && base.depConstraints.length > 0,
    'Missing canonical Nx boundary constraints',
  );
  assert(
    oxlint.jsPlugins?.includes('@nx/oxlint/boundaries-plugin'),
    'Missing Nx Oxlint boundary bridge',
  );
  assert.deepEqual(
    oxlint.rules?.[RULE],
    ['error', base],
    'Oxlint Nx boundary base rule drifted from the canonical policy',
  );

  const expected = new Map();
  expected.set(filesKey(disabled), 'off');
  for (const entry of allowOverrides) {
    expected.set(filesKey(entry.files), ['error', boundaryOptionsWithAllow(entry.allow)]);
  }

  const seen = new Set();
  for (const item of boundaryOverrides(oxlint.overrides)) {
    const key = filesKey(item.files);
    assert(expected.has(key), `Unexpected Oxlint boundary override for files ${key}`);
    assert.deepEqual(
      item.rules[RULE],
      expected.get(key),
      `Oxlint boundary override drifted for files ${key}`,
    );
    seen.add(key);
  }
  for (const key of expected.keys()) {
    assert(seen.has(key), `Missing Oxlint boundary override for files ${key}`);
  }
  return base.depConstraints.length;
}
