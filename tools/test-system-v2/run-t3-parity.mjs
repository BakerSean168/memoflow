#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { startVitest } from 'vitest/node';

const root = fileURLToPath(new URL('../../packages/ai-ui/', import.meta.url));
const directories = ['src/t3-parity', 'tests/t3-parity'];
const include = directories
  .filter((directory) => {
    const exists = existsSync(path.join(root, directory));
    if (!exists) console.log(`T3 parity: skipping absent ${directory}`);
    return exists;
  })
  .map((directory) => `${directory}/**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}`);

if (include.length === 0) {
  console.log('T3 parity: no suite directories present');
} else {
  // Keep the package aliases, environment and setup; only narrow discovery.
  // Vitest owns expected-failure semantics and propagates real failures.
  const context = await startVitest('test', [], {
    root,
    config: path.join(root, 'vitest.config.ts'),
    include,
    watch: false,
    maxWorkers: 1,
    passWithNoTests: true,
  });
  if (!context) process.exitCode = 1;
  await context?.close();
}
