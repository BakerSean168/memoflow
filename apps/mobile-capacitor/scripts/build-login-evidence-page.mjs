#!/usr/bin/env node
/**
 * Build the bundled-login evidence page (#mobile self-test login evidence).
 *
 * Bundles the REAL `/auth` composition root (`AuthApp` → `WebAuthView` +
 * `MobileServerPicker`) into a standalone static page with the app's own Vite
 * pipeline (`apps/web/vite.login-evidence.config.ts`), so the Android emulator
 * self-test can load it as the APK `webDir` and assert the login surfaces that
 * the bundled Capacitor app shows on first launch.
 *
 *   node ./scripts/build-login-evidence-page.mjs
 *
 * Output: `apps/mobile-capacitor/login-evidence-dist` (git-ignored). Point
 * `CAPACITOR_SELFTEST_DIR` there and build the Debug APK as usual.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const scriptDir = import.meta.dirname;
const appDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(appDir, '..', '..');
const outDir = path.join(appDir, 'login-evidence-dist');
const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
const configFile = path.join(repoRoot, 'apps', 'web', 'vite.login-evidence.config.ts');

if (!existsSync(viteBin)) {
  console.error(`[login-evidence] vite not found at ${viteBin}; run pnpm install first`);
  process.exit(1);
}

console.log(`[login-evidence] building ${outDir}`);
const result = spawnSync(
  process.execPath,
  [viteBin, 'build', '--config', configFile, '--logLevel', 'warn'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      NX_TUI: 'false',
      NX_DEFAULT_OUTPUT_STYLE: 'stream',
    },
  },
);
if (result.status !== 0) {
  console.error(`[login-evidence] vite build failed with exit code ${result.status ?? 'signal'}`);
  process.exit(result.status ?? 1);
}

if (!existsSync(path.join(outDir, 'index.html'))) {
  console.error('[login-evidence] build output is missing index.html');
  process.exit(1);
}
const assetsDir = path.join(outDir, 'assets');
const hasJs =
  existsSync(assetsDir) && readdirSync(assetsDir).some((name) => name.endsWith('.js'));
if (!hasJs) {
  console.error('[login-evidence] build output has no JS bundle in assets/');
  process.exit(1);
}
console.log('[login-evidence] done:', outDir);
