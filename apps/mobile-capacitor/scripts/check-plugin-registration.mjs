#!/usr/bin/env node
/**
 * Capacitor plugin registration gate (#1688).
 *
 * Fails when any expected Capacitor plugin disappears from the generated
 * `capacitor.plugins.json` or from the generated Gradle module wiring.
 *
 * Expected plugin list source (centralized here as the single gate manifest):
 *   - `apps/mobile-capacitor/package.json` dependencies (the pinned Capacitor
 *     plugin packages for the Android shell), cross-checked by `cap sync`.
 *   - `@powersync/capacitor@0.10.3` is a native Capacitor plugin whose published
 *     `package.json#exports` only exported `"."`; Capacitor CLI's package
 *     resolver then threw ERR_PACKAGE_PATH_NOT_EXPORTED and `resolvePlugin`
 *     silently returned null, so the plugin was dropped from
 *     `capacitor.plugins.json`, `capacitor.settings.gradle` and
 *     `capacitor.build.gradle`. The repository pnpm patch adds the
 *     `"./package.json": "./package.json"` export (patches/@powersync__capacitor@0.10.3.patch).
 *
 * Usage:
 *   node ./scripts/check-plugin-registration.mjs            # run `cap sync android` (remote mode) then assert
 *   node ./scripts/check-plugin-registration.mjs --no-sync  # assert existing generated artifacts only
 *
 * Cordova plugins (#2004): `cordova-plugin-apkupdater@5.0.1` is a Cordova
 * (not Capacitor) plugin. It never appears in `capacitor.plugins.json` nor in the
 * Capacitor Gradle wiring; Capacitor's Cordova interop instead:
 *   - writes a `<feature name="ApkUpdater">` entry (android-package
 *     `de.kolbasa.apkupdater.ApkUpdater`) into the generated
 *     `android/app/src/main/res/xml/config.xml`,
 *   - copies the plugin Java sources and manifest (FileProvider, receivers) into
 *     `android/capacitor-cordova-android-plugins/`, which
 *     `android/capacitor.settings.gradle` wires as `:capacitor-cordova-android-plugins`.
 * Those generated artifacts are the source of truth asserted below.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const APP_DIR = path.resolve(import.meta.dirname, '..');
const EXPECTED_PLUGINS = [
  {
    pkg: '@capacitor/app',
    classpath: 'com.capacitorjs.plugins.app.AppPlugin',
    gradleProject: 'capacitor-app',
  },
  {
    pkg: '@capacitor/status-bar',
    classpath: 'com.capacitorjs.plugins.statusbar.StatusBarPlugin',
    gradleProject: 'capacitor-status-bar',
  },
  {
    pkg: '@capacitor-community/sqlite',
    classpath: 'com.getcapacitor.community.database.sqlite.CapacitorSQLitePlugin',
    gradleProject: 'capacitor-community-sqlite',
  },
  {
    pkg: '@powersync/capacitor',
    classpath: 'com.powersync.capacitor.PowerSyncPlugin',
    gradleProject: 'powersync-capacitor',
  },
  {
    pkg: 'capacitor-secure-storage-plugin',
    classpath: 'com.whitestein.securestorage.SecureStoragePluginPlugin',
    gradleProject: 'capacitor-secure-storage-plugin',
  },
];

const args = process.argv.slice(2);
const noSync = args.includes('--no-sync');
const violations = [];

// Self-built Capacitor plugins are registered directly in MainActivity instead
// of via capacitor.plugins.json / Gradle module wiring. (`MobileUpdatePlugin`
// was removed in #2004 when the self-built updater was replaced by the
// `cordova-plugin-apkupdater` Cordova plugin asserted separately below.)
const EXPECTED_SELF_REGISTERED_PLUGINS = ['MobileNotificationPlugin'];

// `cordova-plugin-apkupdater@5.0.1` is a Cordova plugin routed through
// Capacitor's Cordova interop (see file header). Assert its real registration
// shape in the generated artifacts.
const EXPECTED_CORDOVA_PLUGINS = [
  {
    id: 'cordova-plugin-apkupdater',
    feature: 'ApkUpdater',
    javaPackage: 'de.kolbasa.apkupdater.ApkUpdater',
    javaSource: 'de/kolbasa/apkupdater/ApkUpdater.java',
    fileProviderClass: 'de.kolbasa.apkupdater.tools.FileProvider',
    fileProviderPaths: 'apkupdater_paths.xml',
  },
];
const cordovaPluginsRoot = path.join(
  APP_DIR,
  'android',
  'capacitor-cordova-android-plugins',
  'src',
  'main',
);
const appConfigXmlPath = path.join(
  APP_DIR,
  'android',
  'app',
  'src',
  'main',
  'res',
  'xml',
  'config.xml',
);
const mainActivityPath = path.join(
  APP_DIR,
  'android',
  'app',
  'src',
  'main',
  'java',
  'top',
  'bakersean',
  'memoflow',
  'MainActivity.java',
);

function fail(message) {
  violations.push(message);
}

if (!noSync) {
  // A clean checkout has no generated assets directory yet (it is git-ignored).
  // `cap sync` writes capacitor.config.json and capacitor.plugins.json there, but
  // does not create the directory itself when server.url lets it skip copying webDir.
  mkdirSync(path.join(APP_DIR, 'android', 'app', 'src', 'main', 'assets'), { recursive: true });
  const sync = spawnSync(
    process.execPath,
    [path.join(APP_DIR, 'scripts', 'cap-sync.mjs'), 'remote'],
    {
      cwd: APP_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        CAPACITOR_MODE: 'remote',
        CAPACITOR_SELFTEST_DIR: '',
        CAPACITOR_SELFTEST_STATIC_URL: '',
      },
    },
  );
  if (sync.error) throw sync.error;
  if (sync.status !== 0) {
    console.error('[mobile-capacitor:plugin-registration] FAIL: cap sync remote failed.');
    process.exit(sync.status ?? 1);
  }
}

const plginsPath = path.join(
  APP_DIR,
  'android',
  'app',
  'src',
  'main',
  'assets',
  'capacitor.plugins.json',
);
const settingsGradlePath = path.join(APP_DIR, 'android', 'capacitor.settings.gradle');
const appBuildGradlePath = path.join(APP_DIR, 'android', 'app', 'capacitor.build.gradle');

if (!existsSync(plginsPath)) {
  fail(`Generated capacitor.plugins.json is missing: ${path.relative(APP_DIR, plginsPath)}`);
} else {
  let plgins = null;
  try {
    plgins = JSON.parse(readFileSync(plginsPath, 'utf8'));
  } catch (error) {
    fail(`Generated capacitor.plugins.json is not valid JSON: ${error.message}`);
  }
  if (Array.isArray(plgins)) {
    const byPkg = new Map();
    for (const entry of plgins) {
      if (entry && typeof entry.pkg === 'string') byPkg.set(entry.pkg, entry.classpath);
    }
    for (const expected of EXPECTED_PLUGINS) {
      if (!byPkg.has(expected.pkg)) {
        fail(
          `Missing Capacitor plugin '${expected.pkg}' in capacitor.plugins.json (found: ${[...byPkg.keys()].join(', ') || 'none'}).`,
        );
      } else if (byPkg.get(expected.pkg) !== expected.classpath) {
        fail(
          `Capacitor plugin '${expected.pkg}' registered classpath '${byPkg.get(expected.pkg)}', expected '${expected.classpath}'.`,
        );
      }
    }
  } else if (plgins !== null) {
    fail('Generated capacitor.plugins.json is not an array.');
  }
}

const settingsGradle = existsSync(settingsGradlePath)
  ? readFileSync(settingsGradlePath, 'utf8')
  : null;
const appBuildGradle = existsSync(appBuildGradlePath)
  ? readFileSync(appBuildGradlePath, 'utf8')
  : null;
if (settingsGradle === null) {
  fail('Generated android/capacitor.settings.gradle is missing.');
}
if (appBuildGradle === null) {
  fail('Generated android/app/capacitor.build.gradle is missing.');
}
for (const expected of EXPECTED_PLUGINS) {
  if (settingsGradle !== null) {
    if (!settingsGradle.includes(`include ':${expected.gradleProject}'`)) {
      fail(
        `Missing Gradle module include ':${expected.gradleProject}' in android/capacitor.settings.gradle.`,
      );
    }
    if (
      !settingsGradle.includes(
        `project(':${expected.gradleProject}').projectDir = new File('../../../node_modules/${expected.pkg}/android')`,
      )
    ) {
      fail(
        `Wrong or missing projectDir for ':${expected.gradleProject}' in android/capacitor.settings.gradle.`,
      );
    }
  }
  if (
    appBuildGradle !== null &&
    !appBuildGradle.includes(`implementation project(':${expected.gradleProject}')`)
  ) {
    fail(
      `Missing dependency 'implementation project(':${expected.gradleProject}')' in android/app/capacitor.build.gradle.`,
    );
  }
}

const mainActivity = existsSync(mainActivityPath) ? readFileSync(mainActivityPath, 'utf8') : null;
if (mainActivity === null) {
  fail(`MainActivity is missing: ${path.relative(APP_DIR, mainActivityPath)}`);
} else {
  for (const pluginClass of EXPECTED_SELF_REGISTERED_PLUGINS) {
    if (!mainActivity.includes(`registerPlugin(${pluginClass}.class)`)) {
      fail(`Missing registerPlugin(${pluginClass}.class) in MainActivity.java.`);
    }
  }
}

// Cordova plugin (cordova-plugin-apkupdater) real registration shape.
const appConfigXml = existsSync(appConfigXmlPath) ? readFileSync(appConfigXmlPath, 'utf8') : null;
if (appConfigXml === null) {
  fail(`Generated ${path.relative(APP_DIR, appConfigXmlPath)} is missing.`);
}
const cordovaModuleManifestPath = path.join(cordovaPluginsRoot, 'AndroidManifest.xml');
const cordovaModuleManifest = existsSync(cordovaModuleManifestPath)
  ? readFileSync(cordovaModuleManifestPath, 'utf8')
  : null;
for (const expected of EXPECTED_CORDOVA_PLUGINS) {
  if (appConfigXml !== null) {
    if (!appConfigXml.includes(`<feature name="${expected.feature}">`)) {
      fail(
        `Missing <feature name="${expected.feature}"> for Cordova plugin '${expected.id}' in generated config.xml.`,
      );
    }
    if (!appConfigXml.includes(`android-package" value="${expected.javaPackage}"`)) {
      fail(
        `Missing android-package "${expected.javaPackage}" for Cordova plugin '${expected.id}' in generated config.xml.`,
      );
    }
  }
  const javaSourcePath = path.join(cordovaPluginsRoot, 'java', expected.javaSource);
  if (!existsSync(javaSourcePath)) {
    fail(
      `Missing generated Cordova plugin source '${expected.javaSource}' under android/capacitor-cordova-android-plugins/src/main/java.`,
    );
  }
  if (cordovaModuleManifest === null) {
    fail(
      'Generated android/capacitor-cordova-android-plugins/src/main/AndroidManifest.xml is missing.',
    );
  } else {
    if (!cordovaModuleManifest.includes(`android:name="${expected.fileProviderClass}"`)) {
      fail(
        `Missing Cordova plugin FileProvider '${expected.fileProviderClass}' in generated capacitor-cordova-android-plugins manifest.`,
      );
    }
    if (
      !cordovaModuleManifest.includes(`@xml/${expected.fileProviderPaths.replace(/\.xml$/, '')}`)
    ) {
      fail(
        `Missing Cordova plugin FileProvider paths '@xml/${expected.fileProviderPaths.replace(/\.xml$/, '')}' in generated capacitor-cordova-android-plugins manifest.`,
      );
    }
  }
  const fileProviderPathsPath = path.join(
    cordovaPluginsRoot,
    'res',
    'xml',
    expected.fileProviderPaths,
  );
  if (!existsSync(fileProviderPathsPath)) {
    fail(
      `Missing generated Cordova plugin FileProvider paths resource 'res/xml/${expected.fileProviderPaths}' under android/capacitor-cordova-android-plugins/src/main.`,
    );
  }
}

if (violations.length > 0) {
  console.error('[mobile-capacitor:plugin-registration] FAIL');
  for (const violation of violations) console.error(`  - ${violation}`);
  process.exit(1);
}

console.log(
  `[mobile-capacitor:plugin-registration] passed: ${EXPECTED_PLUGINS.length} expected plugins registered (${EXPECTED_PLUGINS.map((p) => p.pkg).join(', ')}); ${EXPECTED_SELF_REGISTERED_PLUGINS.length} self-registered plugins present (${EXPECTED_SELF_REGISTERED_PLUGINS.join(', ')}); ${EXPECTED_CORDOVA_PLUGINS.length} Cordova plugin(s) registered (${EXPECTED_CORDOVA_PLUGINS.map((p) => p.id).join(', ')}).`,
);
