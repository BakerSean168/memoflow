/*
 * This verifier must import the package through its published entry points;
 * relative imports would bypass the export map and invalidate the test.
 */
/* eslint-disable @nx/enforce-module-boundaries */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import * as root from '@memoflow/app-vue';
import * as di from '@memoflow/app-vue/di';

const packageRoot = new URL('../', import.meta.url);
const packageJson = JSON.parse(readFileSync(new URL('package.json', packageRoot), 'utf8'));

for (const [subpath, conditions] of Object.entries(packageJson.exports)) {
  // A plain string export publishes one built target; an object export maps
  // conditions to targets.
  const targets =
    typeof conditions === 'string' ? [['default', conditions]] : Object.entries(conditions);

  for (const [condition, target] of targets) {
    // The `@memoflow/source` condition publishes the TypeScript source tree;
    // every other condition publishes the built package.
    const expectedRoot = condition === '@memoflow/source' ? './src/' : './dist/';
    assert.ok(
      target.startsWith(expectedRoot),
      `${subpath} ${condition} target must resolve from ${expectedRoot}: ${target}`,
    );
    assert.ok(
      existsSync(new URL(target.slice(2), packageRoot)),
      `${subpath} target is missing: ${target}`,
    );
  }
}

const sharedKeyNames = Object.keys(root).filter((name) => name.endsWith('_KEY') && name in di);

assert.ok(sharedKeyNames.length > 0, 'No shared injection keys were exported');

for (const name of sharedKeyNames) {
  assert.strictEqual(root[name], di[name], `${name} is duplicated across package entry points`);
}

console.log(
  `Verified ${Object.keys(packageJson.exports).length} dist exports and ${sharedKeyNames.length} shared injection keys.`,
);
