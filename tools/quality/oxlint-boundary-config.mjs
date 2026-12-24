/**
 * Oxlint boundary bridge derived from the canonical Nx boundary policy.
 *
 * `nx-boundary-policy.mjs` owns the module-boundary constraints. The Oxlint JS
 * bridge in `.oxlintrc.json` is a *derived* artifact: this module renders the
 * rule and the file-scoped overrides from the policy, and
 * `tools/quality/sync-oxlint-boundary.mjs` writes them into the checked-in
 * configuration (or fails closed when they drift).
 *
 * The boundary blocks are never hand-edited: change the policy, then re-run
 * `node ./tools/quality/sync-oxlint-boundary.mjs --write`.
 */
import assert from 'node:assert/strict';
import {
  boundaryAllowOverrides,
  boundaryDisabledFiles,
  boundaryOptionsWithAllow,
  moduleBoundaryOptions,
} from './nx-boundary-policy.mjs';

/** Rule name of the Nx module-boundary rule inside the Oxlint bridge. */
export const BOUNDARY_RULE = '@nx/enforce-module-boundaries';

/** Oxlint JS plugin that evaluates the Nx module-boundary rule. */
export const BOUNDARY_PLUGIN = '@nx/oxlint/boundaries-plugin';

const filesKey = (files) => JSON.stringify(files ?? null);

/** The base boundary rule block written into `rules`. */
export function buildBoundaryRule() {
  return ['error', moduleBoundaryOptions];
}

/** The file-scoped boundary override blocks written into `overrides`. */
export function buildBoundaryOverrides() {
  return [
    {
      files: boundaryDisabledFiles,
      rules: { [BOUNDARY_RULE]: 'off' },
    },
    ...boundaryAllowOverrides.map((entry) => ({
      files: entry.files,
      rules: { [BOUNDARY_RULE]: ['error', boundaryOptionsWithAllow(entry.allow)] },
    })),
  ];
}

function isBoundaryOverride(entry) {
  return Boolean(entry?.rules && entry.rules[BOUNDARY_RULE] !== undefined);
}

/**
 * Apply the derived boundary blocks to an Oxlint configuration.
 *
 * Existing boundary overrides keep their position so the generated file has a
 * stable diff; a stale boundary override is dropped and a missing one is
 * appended.
 */
export function applyBoundaryPolicy(config) {
  const overrides = config.overrides ?? [];
  const expected = new Map(
    buildBoundaryOverrides().map((entry) => [filesKey(entry.files), entry]),
  );
  const seen = new Set();

  const next = [];
  for (const entry of overrides) {
    if (!isBoundaryOverride(entry)) {
      next.push(entry);
      continue;
    }
    const key = filesKey(entry.files);
    const replacement = expected.get(key);
    if (!replacement) continue; // stale boundary override: the policy no longer owns it
    seen.add(key);
    next.push(replacement);
  }
  for (const [key, entry] of expected) {
    if (!seen.has(key)) next.push(entry);
  }

  return {
    ...config,
    rules: { ...(config.rules ?? {}), [BOUNDARY_RULE]: buildBoundaryRule() },
    overrides: next,
  };
}

/**
 * Fail closed when the checked-in Oxlint configuration drifted from the policy.
 * Returns the number of verified dependency constraints.
 */
export function checkBoundaryPolicy(config, policy = {}) {
  const {
    moduleBoundaryOptions: base = moduleBoundaryOptions,
    boundaryAllowOverrides: allowOverrides = boundaryAllowOverrides,
    boundaryDisabledFiles: disabled = boundaryDisabledFiles,
  } = policy;

  assert(
    Array.isArray(base?.depConstraints) && base.depConstraints.length > 0,
    'Missing canonical Nx boundary constraints',
  );
  assert(
    config.jsPlugins?.includes(BOUNDARY_PLUGIN),
    'Missing Nx Oxlint boundary bridge',
  );
  assert.deepEqual(
    config.rules?.[BOUNDARY_RULE],
    ['error', base],
    'Oxlint Nx boundary base rule drifted from the canonical policy',
  );

  const expected = new Map();
  expected.set(filesKey(disabled), 'off');
  for (const entry of allowOverrides) {
    expected.set(filesKey(entry.files), ['error', boundaryOptionsWithAllow(entry.allow)]);
  }

  const seen = new Set();
  for (const item of (config.overrides ?? []).filter(isBoundaryOverride)) {
    const key = filesKey(item.files);
    assert(expected.has(key), `Unexpected Oxlint boundary override for files ${key}`);
    assert.deepEqual(
      item.rules[BOUNDARY_RULE],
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
