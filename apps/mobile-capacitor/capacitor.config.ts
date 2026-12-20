import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Two supported build/sync modes:
 *
 * - `remote`  (default): the WebView loads the hosted MemoFlow web app, with
 *               same-origin cookies, `/api/v1/*`, AI SSE streaming and
 *               notification EventSource working without server changes.
 * - `bundled`: the WebView loads the `apps/web/dist` copy synced into the APK
 *               (`https://localhost`). See docs/build.md for API/CORS caveats.
 *
 * Switch with `CAPACITOR_MODE=bundled|remote` (see scripts/cap-sync.mjs).
 */
/**
 * #1688 mobile SQLite verification package (temporary, removed after device verification):
 *
 * `CAPACITOR_SELFTEST_DIR` points `webDir` at a self-test page directory built by
 * `scripts/build-selftest-page.mjs` (relative to apps/mobile-capacitor, e.g. `./selftest-dist`),
 * so the Debug/Release APK loads the minimal PowerSync + SQLite self-test page without the
 * business UI. `CAPACITOR_SELFTEST_STATIC_URL` makes the WebView load the self-test page from a
 * dedicated static server origin (see the `server` section below) — it is only meant for the
 * self-test APK. Both variables are unset for every normal build; normal builds keep the
 * existing `remote`/`bundled` behaviour.
 */
const selfTestDir = process.env.CAPACITOR_SELFTEST_DIR;
const selfTestStaticUrl = process.env.CAPACITOR_SELFTEST_STATIC_URL;
// Bundled origin scheme. Default `https` (production / normal bundled builds).
// The login-evidence self-test APK sets `CAPACITOR_SCHEME=http` so its WebView
// origin is `http://localhost`, matching the throwaway http test backend and
// avoiding mixed-content blocking on the older API-30 emulator WebView.
const bundledScheme = process.env.CAPACITOR_SCHEME === 'http' ? 'http' : 'https';
const mode = process.env.CAPACITOR_MODE === 'bundled' ? 'bundled' : 'remote';
const serverUrl = process.env.CAPACITOR_SERVER_URL ?? 'https://memoflow.bakersean.top';

/**
 * Release safety: `cap sync` writes `android.webContentsDebuggingEnabled` into
 * android/app/src/main/assets/capacitor.config.json for every build type, so it
 * is pinned to `false` here (issue #1686, decision ②).
 *
 * Debug builds still allow `chrome://inspect`: android/app/src/debug/AndroidManifest.xml
 * sets `android:debuggable="true"`, which lets the WebView expose debugging on Android
 * without touching the shared config or the Release manifest.
 */
const webContentsDebuggingEnabled = false;

const config: CapacitorConfig = {
  appId: 'top.bakersean.memoflow',
  appName: 'MemoFlow',
  // Relative to apps/mobile-capacitor: the apps/web production build output
  // (`pnpm nx run web:build --configuration=production` writes `dist/apps/web`).
  // The #1688 self-test APK overrides it with CAPACITOR_SELFTEST_DIR
  // (scripts/build-selftest-page.mjs).
  webDir: selfTestDir || '../../dist/apps/web',
  backgroundColor: '#181A1F',
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled,
  },
  server: selfTestStaticUrl
    ? {
        // Self-test APK only (CAPACITOR_SELFTEST_STATIC_URL): load the self-test page from a
        // dedicated static server origin, e.g. `http://<lan-ip>:5174/` serving selftest-dist
        // (scripts/verify/serve-selftest.mjs).
        url: selfTestStaticUrl,
        cleartext: selfTestStaticUrl.startsWith('http://'),
        allowNavigation: [new URL(selfTestStaticUrl).host],
      }
    : mode === 'bundled'
      ? {
          androidScheme: bundledScheme,
        }
      : {
          url: serverUrl,
          cleartext: serverUrl.startsWith('http://'),
          allowNavigation: [
            'memoflow.bakersean.top',
            '*.bakersean.top',
            'github.com',
            '*.github.com',
          ],
        },
};

export default config;
