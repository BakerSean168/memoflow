#!/usr/bin/env node
/**
 * Sync Capacitor Android project for one of the two supported modes.
 *
 *   node ./scripts/cap-sync.mjs bundled   # CAPACITOR_MODE=bundled (local assets)
 *   node ./scripts/cap-sync.mjs remote    # CAPACITOR_MODE=remote (hosted web)
 *
 * The mode is passed explicitly so Windows cmd.exe / PowerShell / Git Bash
 * behave the same way. This script then runs `cap sync android` from the app
 * directory and re-runs the release safety check on the generated config.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const mode = process.argv[2] === 'remote' ? 'remote' : 'bundled';
const appDir = path.resolve(import.meta.dirname, '..');
const rootDir = path.resolve(appDir, '..', '..');

function resolveCapacitorCli() {
  // Capacitor 9 ships the executable as `bin/capacitor` (package.json#bin.capacitor);
  // there is no `bin/capacitor.js` anymore.
  const rootCli = path.join(rootDir, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
  if (existsSync(rootCli)) return rootCli;
  const store = path.join(rootDir, 'node_modules', '.pnpm');
  if (!existsSync(store)) return null;
  for (const entry of readdirSync(store)) {
    if (!/^@capacitor\+cli@/.test(entry)) continue;
    const candidate = path.join(
      store,
      entry,
      'node_modules',
      '@capacitor',
      'cli',
      'bin',
      'capacitor',
    );
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const capacitorCli = resolveCapacitorCli();
if (!capacitorCli) {
  console.error(
    '[cap-sync] @capacitor/cli is not installed. Run `pnpm install` at the repository root first.',
  );
  process.exit(1);
}

console.log(`[cap-sync] CAPACITOR_MODE=${mode}`);
// Remote sync can run before a web build, when Capacitor skips the asset copy.
mkdirSync(path.join(appDir, 'android/app/src/main/assets'), { recursive: true });
const result = spawnSync(process.execPath, [capacitorCli, 'sync', 'android'], {
  cwd: appDir,
  stdio: 'inherit',
  env: { ...process.env, CAPACITOR_MODE: mode },
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const check = spawnSync(
  process.execPath,
  [path.join(appDir, 'scripts', 'check-release-config.mjs')],
  {
    cwd: appDir,
    stdio: 'inherit',
  },
);
if (check.error) throw check.error;
process.exit(check.status ?? 1);
