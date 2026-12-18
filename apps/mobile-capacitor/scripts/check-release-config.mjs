#!/usr/bin/env node
/**
 * Release safety gate for the Capacitor Android shell (issue #1686).
 *
 * Fails when a Release build could expose WebView remote debugging, ship a
 * debug-only manifest, or leak credentials into the repository. Run by:
 *   - `pnpm nx run mobile-capacitor:check-release-config` (manual target)
 *   - `memoflow:governance-check` in CI
 *   - `scripts/cap-sync.mjs` after every `cap sync android`
 *
 * Checks:
 *   1. capacitor.config.ts must pin `webContentsDebuggingEnabled` to false.
 *   2. `cap sync` output capacitor.config.json (when present locally) must not
 *      enable debugging.
 *   3. No source file under android/app/src or scripts may set
 *      webContentsDebuggingEnabled=true.
 *   4. android:debuggable="true" may only live under android/app/src/debug/.
 *   5. No keystore/keystore-properties files may be tracked in the repository.
 *
 * Exit code 0 = safe, 1 = violation(s) found.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const APP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..');
const violations = [];

function fail(message) {
  violations.push(message);
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.gradle' || entry.name === 'build')
      continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// 1. Source Capacitor config.
const capacitorConfigPath = path.join(APP_DIR, 'capacitor.config.ts');
const capacitorConfig = readIfExists(capacitorConfigPath);
if (capacitorConfig === null) {
  fail('capacitor.config.ts is missing.');
} else {
  if (/webContentsDebuggingEnabled\s*:\s*true\b/.test(capacitorConfig)) {
    fail(
      'capacitor.config.ts sets webContentsDebuggingEnabled: true — Release builds must debug-off.',
    );
  }
  const direct = capacitorConfig.match(/webContentsDebuggingEnabled\s*:\s*([^,\n}]+)/);
  if (direct) {
    const value = direct[1].trim();
    const allowed = value === 'false' || value === 'webContentsDebuggingEnabled';
    if (!allowed) {
      fail(
        `capacitor.config.ts sets webContentsDebuggingEnabled to "${value}" instead of pinning it to false.`,
      );
    }
  }
}

// 2. `cap sync` output (only exists on a dev machine after sync; git-ignored).
const generatedConfigPath = path.join(
  APP_DIR,
  'android',
  'app',
  'src',
  'main',
  'assets',
  'capacitor.config.json',
);
const generatedConfig = readIfExists(generatedConfigPath);
if (generatedConfig !== null) {
  try {
    const parsed = JSON.parse(generatedConfig);
    if (parsed?.android?.webContentsDebuggingEnabled === true) {
      fail(
        'Generated android/app/src/main/assets/capacitor.config.json has android.webContentsDebuggingEnabled=true — re-run `cap sync` after fixing capacitor.config.ts.',
      );
    }
  } catch (error) {
    fail(`Generated capacitor.config.json is not valid JSON: ${error.message}`);
  }
}

// 3. Any explicit `webContentsDebuggingEnabled = true` / `: true` in source.
const scanFiles = [
  capacitorConfigPath,
  ...walk(path.join(APP_DIR, 'android', 'app', 'src')),
  ...walk(path.join(APP_DIR, 'scripts')),
].filter((file) => existsSync(file) && !file.endsWith('check-release-config.mjs'));

for (const file of scanFiles) {
  const content = readFileSync(file, 'utf8');
  for (const match of content.matchAll(
    /webContentsDebuggingEnabled["']?\s*[:=]\s*["']?(true|false)["']?/g,
  )) {
    if (match[1] === 'true') {
      fail(
        `${path.relative(REPO_ROOT, file)} sets webContentsDebuggingEnabled=true — Release must be false.`,
      );
    }
  }
}

// 4. android:debuggable may only live under the debug source set.
for (const file of scanFiles) {
  const rel = path.relative(APP_DIR, file).replaceAll(path.sep, '/');
  if (!rel.endsWith('AndroidManifest.xml')) continue;
  if (
    /android:debuggable="true"/.test(readFileSync(file, 'utf8')) &&
    !rel.startsWith('android/app/src/debug/')
  ) {
    fail(`${rel} sets android:debuggable="true" outside android/app/src/debug/.`);
  }
}

// 5. No signing material tracked in the repository.
const git = spawnSync('git', ['ls-files', '--', 'apps/mobile-capacitor'], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
});
if (git.status === 0) {
  for (const file of (git.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)) {
    if (/\.(keystore|jks|p12|pfx)$/i.test(file) || /keystore\.properties$/i.test(file)) {
      fail(`Signing material must not be tracked in the repository: ${file}`);
    }
  }
}

if (violations.length > 0) {
  console.error('[mobile-capacitor:release-config] FAIL');
  for (const violation of violations) console.error(`  - ${violation}`);
  process.exit(1);
}

console.log(
  '[mobile-capacitor:release-config] passed: webContentsDebuggingEnabled pinned false, debug-only manifest isolated, no signing material tracked.',
);
