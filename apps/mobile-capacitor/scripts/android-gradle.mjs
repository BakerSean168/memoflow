#!/usr/bin/env node
/**
 * Run one explicit Android operation from the Nx manual targets.
 *
 *   node ./scripts/android-gradle.mjs debug    # cap sync (bundled) + gradlew assembleDebug
 *   node ./scripts/android-gradle.mjs release  # cap sync (bundled) + gradlew assembleRelease
 *   node ./scripts/android-gradle.mjs open     # cap sync + cap open android
 *
 * The Android toolchain (JDK 21 + Android SDK + Gradle wrapper) is a developer
 * machine concern: CI runners never invoke these targets, so a missing JDK or
 * SDK fails loudly here with a readable hint instead of breaking default lanes.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const task =
  process.argv[2] === 'release' ? 'release' : process.argv[2] === 'open' ? 'open' : 'debug';
const appDir = path.resolve(import.meta.dirname, '..');
const androidDir = path.join(appDir, 'android');
const rootDir = path.resolve(appDir, '..', '..');
const isWindows = process.platform === 'win32';

function fail(message) {
  console.error(`[mobile-capacitor] ${message}`);
  process.exit(1);
}

function javaVersion() {
  const probe = spawnSync('java', ['-version'], { encoding: 'utf8' });
  if (probe.error) return null;
  const text = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
  const match = text.match(/version "([^"]+)"/);
  return match ? match[1] : null;
}

function run(executable, args, options) {
  const result = spawnSync(executable, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
if (!sdk) {
  fail(
    'ANDROID_HOME / ANDROID_SDK_ROOT is not set. Install the Android SDK (Platform 37, Build-Tools 36/37) and export ANDROID_HOME before running Android targets. See apps/mobile-capacitor/docs/build.md.',
  );
}
if (!existsSync(sdk)) {
  fail(`ANDROID_HOME points to a missing directory: ${sdk}`);
}
const java = javaVersion();
if (!java) {
  fail(
    'java is not on PATH. Install JDK 21 (Temurin) and set JAVA_HOME. See apps/mobile-capacitor/docs/build.md.',
  );
}
if (!java.startsWith('21')) {
  fail(`JDK 21 is required (found ${java}). Set JAVA_HOME to a JDK 21 installation.`);
}

const gradlew = path.join(androidDir, isWindows ? 'gradlew.bat' : 'gradlew');
if (!existsSync(gradlew)) {
  fail(`Gradle wrapper not found at ${gradlew}`);
}

// `cap sync` populates android/capacitor.settings.gradle, capacitor.build.gradle
// and the main assets. The manual targets default to bundled mode; pass
// CAPACITOR_MODE=remote to sync the hosted-web configuration instead.
const mode = process.env.CAPACITOR_MODE === 'remote' ? 'remote' : 'bundled';
const syncStatus = run(process.execPath, [path.join(appDir, 'scripts', 'cap-sync.mjs'), mode], {
  cwd: appDir,
});
if (syncStatus !== 0) process.exit(syncStatus);

if (!process.env.CAPACITOR_SELFTEST_DIR) {
  const nodeGateStatus = run(
    process.execPath,
    [path.join(appDir, 'scripts', 'check-mobile-bundle-node.mjs')],
    { cwd: appDir },
  );
  if (nodeGateStatus !== 0) process.exit(nodeGateStatus);
}

if (task === 'open') {
  const capacitorCli = (() => {
    const direct = path.join(rootDir, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor.js');
    if (existsSync(direct)) return direct;
    const store = path.join(rootDir, 'node_modules', '.pnpm');
    if (existsSync(store)) {
      for (const entry of readdirSync(store)) {
        if (!/^@capacitor\+cli@/.test(entry)) continue;
        const candidate = path.join(
          store,
          entry,
          'node_modules',
          '@capacitor',
          'cli',
          'bin',
          'capacitor.js',
        );
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  })();
  if (!capacitorCli) fail('@capacitor/cli is not installed. Run `pnpm install` first.');
  process.exit(run(process.execPath, [capacitorCli, 'open', 'android'], { cwd: appDir }));
}

const variant = task === 'release' ? 'Release' : 'Debug';
console.log(`[mobile-capacitor] gradlew assemble${variant} (CAPACITOR_MODE=${mode})`);
const gradleArgs = [`assemble${variant}`, '--no-daemon'];
const gradleStatus = isWindows
  ? run('cmd', ['/d', '/s', '/c', 'gradlew.bat', ...gradleArgs], {
      cwd: androidDir,
      env: { ...process.env, ANDROID_HOME: sdk },
    })
  : run(gradlew, gradleArgs, {
      cwd: androidDir,
      env: { ...process.env, ANDROID_HOME: sdk },
    });
if (gradleStatus !== 0) process.exit(gradleStatus);

const apk = path.join(
  androidDir,
  'app',
  'build',
  'outputs',
  'apk',
  task === 'release' ? 'release' : 'debug',
  task === 'release' ? 'app-release.apk' : 'app-debug.apk',
);
console.log(`[mobile-capacitor] APK: ${apk}`);
