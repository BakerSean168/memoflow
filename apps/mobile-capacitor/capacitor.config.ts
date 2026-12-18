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
  // Relative to apps/mobile-capacitor: the apps/web production build output.
  webDir: '../web/dist',
  backgroundColor: '#181A1F',
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled,
  },
  server:
    mode === 'bundled'
      ? {
          androidScheme: 'https',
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
