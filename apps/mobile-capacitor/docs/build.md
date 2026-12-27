# Building the Capacitor Android app

Minimal toolchain, build steps, device install and local signing for
`apps/mobile-capacitor`.

This document is the source of truth for the manual Android workflow. CI does **not**
install the Android toolchain and never runs Android targets; those targets are explicit
Nx targets listed below.

## Toolchain

| Tool                  | Version                 | Notes                                                     |
| --------------------- | ----------------------- | --------------------------------------------------------- |
| JDK                   | 21 (Eclipse Temurin 21) | `JAVA_HOME` must point to it; `java -version` must say 21 |
| Android SDK Platform  | 37                      | `sdkmanager "platforms;android-37"`                       |
| Android Build-Tools   | 36 or 37                | `sdkmanager "build-tools;36.0.0"` (or 37)                 |
| Gradle                | 9.8.2 (wrapper)         | supplied by `android/gradle/wrapper`, no separate install |
| Android Gradle Plugin | 9.4.1                   | `android/build.gradle` classpath                          |

Install JDK 21 (Temurin) and put `JAVA_HOME` + `java` on `PATH`. Install the Android
command-line tools, accept licenses, then install Platform 37 and Build-Tools 36/37. Set
`ANDROID_HOME` (or `ANDROID_SDK_ROOT`) to the SDK root:

PowerShell:

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:PATH = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:PATH"
java -version   # must report 21
```

Git Bash / WSL:

```bash
export ANDROID_HOME="$HOME/Android/Sdk"   # or your SDK root
export JAVA_HOME=/path/to/jdk-21
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
```

The build scripts fail with a readable message when `ANDROID_HOME` is missing or the JDK
is not 21.

## Installing JS dependencies

`@capacitor/*` are declared in `apps/mobile-capacitor/package.json` and installed by the
root `pnpm install` (single lockfile at the repository root). Run it once before the
first `cap sync`.

## Build the web bundle first

The web UI is built from `apps/web` (the Nx target `web:build` produces `dist/apps/web`,
which is the `webDir` in `capacitor.config.ts`):

```bash
pnpm nx run web:build --configuration=production
```

`build-android-debug` / `build-android-release` declare `dependsOn: ["web:build"]`, so Nx
builds the web bundle for you before Android.

## Mode switch: `remote` vs `bundled`

`capacitor.config.ts` reads `CAPACITOR_MODE`:

- `remote` (default): WebView points at `https://memoflow.bakersean.top`
  (`CAPACITOR_SERVER_URL` overrides). The APK stays small and same-origin cookies, SSE and
  EventSource work against production.
- `bundled`: WebView loads the local `dist/apps/web` copy packaged into the APK
  (`https://localhost`, `androidScheme: https`). It authenticates with a Bearer session
  token from native secure storage and resolves the API via `GET /api/v1/server-info`;
  `capacitor-secure-storage-plugin` must be bundled for device builds.

Sync explicitly with one of the two modes:

```bash
# remote (hosted web)
pnpm nx run mobile-capacitor:sync

# bundled (local web dist inside the APK)
pnpm nx run mobile-capacitor:sync:bundled
```

`build-android-debug` / `build-android-release` default to `CAPACITOR_MODE=bundled`; set
`CAPACITOR_MODE=remote` in the environment to build the hosted-web variant instead.

The bundled build also runs `scripts/check-mobile-bundle-node.mjs` after `web:build`
(`check-mobile-bundle-node` Nx target) and fails if production Task/Goal/Routine/Notification sources or
the `dist/apps/web` bundle re-introduce `node:*` / Node builtin imports into the WebView
packaging chain.

## Build APKs

```bash
# Debug (debuggable=true, chrome://inspect enabled via src/debug/AndroidManifest.xml)
pnpm nx run mobile-capacitor:build-android-debug

# Release (debugging disabled, minified, needs local keystore — see below)
pnpm nx run mobile-capacitor:build-android-release
```

Outputs:

- Debug: `apps/mobile-capacitor/android/app/build/outputs/apk/debug/app-debug.apk`
- Release: `apps/mobile-capacitor/android/app/build/outputs/apk/release/app-release.apk`

Run the release gate independently any time:

```bash
pnpm nx run mobile-capacitor:check-release-config
```

Plugin discovery (`cap sync android`) is checked by
`node ./apps/mobile-capacitor/scripts/check-plugin-registration.mjs` (also part of
`memoflow:governance-check` in CI): it syncs and asserts that all five expected Capacitor
plugins, including `@powersync/capacitor`, appear in the generated
`capacitor.plugins.json` and Gradle module wiring.

`@powersync/capacitor@0.10.3` is patched by `patches/@powersync__capacitor@0.10.3.patch`
(pnpm `patchedDependencies`). The patch makes two minimal upstream fixes and applies only
while the locked `0.10.3` is in use; **remove the patch once upstream ships both fixes in a
release**:

1. **`exports`** — add `"./package.json": "./package.json"` to `package.json#exports`.
   Without it the Capacitor CLI package resolver cannot read `package.json#capacitor`
   metadata and silently skips the plugin.
2. **AGP 9 proguard API** — in the plugin's `android/build.gradle`, the release `buildType`
   called `getDefaultProguardFile('proguard-android.txt')`. AGP 9 rejects that file because
   it implies `-dontoptimize`; the patch switches to `getDefaultProguardFile('proguard-android-optimize.txt')`
   (the AGP-recommended migration) so the plugin evaluates under AGP 9.4.1 / Gradle 9.8.2.

Both fixes are pure configuration edits; no version is bumped and no plugin/AGP/Capacitor
version is downgraded.

## Self-test APK (#1688, temporary)

The PowerSync + native SQLite verification APKs load a minimal self-test page instead of the
business UI. Build them with `CAPACITOR_SELFTEST_DIR` pointing at the standalone page dir so
`cap sync` bundles it as `webDir`:

```bash
node ./apps/mobile-capacitor/scripts/build-selftest-page.mjs --out ./apps/mobile-capacitor/selftest-dist
CAPACITOR_SELFTEST_DIR=./selftest-dist pnpm nx run mobile-capacitor:build-android-debug

# signed, R8-minified release: provide the four MEMOFLOW_ANDROID_RELEASE_* env vars (a
# throwaway local keystore is fine — never the production signing material)
CAPACITOR_SELFTEST_DIR=./selftest-dist pnpm nx run mobile-capacitor:build-android-release
```

Verification and per-item pass criteria for these packages are in
[mobile-selftest-verification.md](mobile-selftest-verification.md). These artifacts are never
committed.

## Install on a real device

Enable USB debugging on the phone and connect it via USB:

```bash
adb devices
adb install -r apps/mobile-capacitor/android/app/build/outputs/apk/debug/app-debug.apk
```

For a release APK:

```bash
adb install -r apps/mobile-capacitor/android/app/build/outputs/apk/release/app-release.apk
```

Debug WebView inspection: open `chrome://inspect` in Chrome/Edge on the development
machine while the Debug APK is running — the WebView target appears because the Debug
manifest sets `android:debuggable="true"`. Release builds never expose it; the shared
`capacitor.config.ts` pins `webContentsDebuggingEnabled: false` and
`check-release-config.mjs` fails CI when that regresses.

## Release signing (local only)

Signing keys **never** enter the repository. Keep the keystore on the Windows machine
outside tracked paths, e.g. `apps/mobile-capacitor/android/keystore/memoflow-release.jks`,
and create `apps/mobile-capacitor/android/keystore.properties` locally (both are in
`android/.gitignore`; the release gate also fails if signing files are ever tracked):

```properties
storeFile=keystore/memoflow-release.jks
storePassword=****
keyAlias=memoflow-release
keyPassword=****
```

`android/app/build.gradle` loads `keystore.properties` (or the equivalent environment
variables `MEMOFLOW_ANDROID_RELEASE_STORE_FILE`, `MEMOFLOW_ANDROID_RELEASE_STORE_PASSWORD`,
`MEMOFLOW_ANDROID_RELEASE_KEY_ALIAS`, `MEMOFLOW_ANDROID_RELEASE_KEY_PASSWORD`) and signs
`buildTypes.release` with it. Without those values the release build still assembles but
is unsigned, so the gate and the local docs keep secrets out of git.

Create the Java keystore once (example — run locally and protect the passwords):

```bash
keytool -genkeypair -v -keystore apps/mobile-capacitor/android/keystore/memoflow-release.jks \
  -alias memoflow-release -keyalg RSA -keysize 2048 -validity 10000
```

## Version numbers

`android/variables.gradle` holds `memoflowVersionCode` and `memoflowVersionName` (used by
`android/app/build.gradle`). Bump both for every GitHub Release.

## GitHub Release and Nightly APK

`release-publish.yml` runs one optional job per channel. A failed APK job does not block desktop
or server publication. Cancellation stops finalization.

- **Nightly** runs `mobile-android` to build a signed `bundled` Release APK (`MemoFlow-Android-<version>.apk` plus
  `.sha256`) at the exact Nightly SHA, setting `MEMOFLOW_ANDROID_VERSION_CODE` to the
  workflow run number and `MEMOFLOW_ANDROID_VERSION_NAME` to the Nightly version so testers
  can upgrade in place without losing local SQLite data. It verifies the signature with
  `apksigner`, checks plugin registration and bundled config (`assets/public/index.html`,
  no `server.url`, `webContentsDebuggingEnabled=false`), and uploads both files to the
  draft release.
- **Stable** runs `promote-android` to verify the APK and checksum named for the selected
  `source_nightly` tag and upload the same binary. This job does not use signing keys.

Configure these four GitHub repository secrets to enable automated Nightly APK builds:

| Secret                              | Value                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `ANDROID_RELEASE_KEYSTORE_BASE64`   | Base64-encoded release `.jks` keystore (`base64 -w0 memoflow-release.jks`) |
| `ANDROID_RELEASE_KEYSTORE_PASSWORD` | Keystore password                                                          |
| `ANDROID_RELEASE_KEY_ALIAS`         | Signing key alias                                                          |
| `ANDROID_RELEASE_KEY_PASSWORD`      | Signing key password                                                       |

When any secret is missing, the Nightly job emits a warning and skips APK upload cleanly.
For one-off manual releases, sign locally as above, assemble the release APK, and attach
it as a release asset.
