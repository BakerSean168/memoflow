#!/usr/bin/env node
/**
 * Generate the Oxlint boundary bridge from the canonical Nx boundary policy.
 *
 * `.oxlintrc.json` is a checked-in artifact. Its module-boundary blocks are
 * derived from `tools/quality/nx-boundary-policy.mjs`; this tool renders them
 * and either writes them back (`--write`) or fails closed when the checked-in
 * configuration drifted (`--check`).
 *
 *   node ./tools/quality/sync-oxlint-boundary.mjs --write
 *   node ./tools/quality/sync-oxlint-boundary.mjs --check
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyBoundaryPolicy, checkBoundaryPolicy } from './oxlint-boundary-config.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '..', '..');
const configPath = path.join(workspaceRoot, '.oxlintrc.json');

/** Normalize the generated JSON with the repository formatter. */
function formatConfig(file) {
  const require = createRequire(import.meta.url);
  const packageRoot = path.dirname(require.resolve('oxfmt/package.json'));
  const result = spawnSync(
    process.execPath,
    [path.join(packageRoot, 'bin', 'oxfmt'), file],
    { cwd: workspaceRoot, encoding: 'utf8' },
  );
  if (result.status !== 0) {
    console.warn(
      `[oxlint-boundary] formatter did not run cleanly; run \`node ./tools/quality/fmt.mjs --write\` before committing`,
    );
  }
}

export function syncOxlintBoundary({ write = false } = {}) {
  const raw = readFileSync(configPath, 'utf8');
  const config = JSON.parse(raw);

  if (!write) {
    const constraints = checkBoundaryPolicy(config);
    console.log(
      `[oxlint-boundary] ${constraints} dependency constraints match the canonical policy`,
    );
    return 0;
  }

  const next = applyBoundaryPolicy(config);
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (serialized === raw) {
    console.log('[oxlint-boundary] .oxlintrc.json already matches the canonical policy');
    return 0;
  }
  writeFileSync(configPath, serialized);
  formatConfig(configPath);
  const constraints = checkBoundaryPolicy(JSON.parse(readFileSync(configPath, 'utf8')));
  console.log(
    `[oxlint-boundary] regenerated .oxlintrc.json from the canonical policy (${constraints} dependency constraints)`,
  );
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  let write = false;
  for (const arg of argv) {
    if (arg === '--write') write = true;
    else if (arg === '--check') write = false;
    else throw new Error(`unknown argument ${arg}`);
  }
  process.exitCode = syncOxlintBoundary({ write });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
