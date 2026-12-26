# MemoFlow Mobile (Capacitor Android)

Capacitor 9 Android shell for the MemoFlow web app (`apps/web`). It is a thin native
wrapper: the UI is the existing Vue 3 web build, while Capacitor provides the APK, the
WebView host, the splash/icon resources and the Android back-button plumbing.

- Package / `applicationId`: `top.bakersean.memoflow`
- Min SDK 26 / compile & target SDK 37 / Gradle 9.8.2 (wrapper) / AGP 9.4.1
- Distribution: GitHub Release APK, signed locally (see [docs/build.md](docs/build.md))

This app is the successor to the paused React Native client in `apps/mobile`; see
[docs/mobile-retirement.md](docs/mobile-retirement.md) for the `apps/mobile` retirement criteria.

## Two modes

`capacitor.config.ts` supports two build/sync modes. Both stay available; neither is
removed in this phase.

| Mode      | `CAPACITOR_MODE` | WebView loads                                                | Use                                                                  |
| --------- | ---------------- | ------------------------------------------------------------ | -------------------------------------------------------------------- |
| `remote`  | `remote`         | `https://memoflow.bakersean.top` (or `CAPACITOR_SERVER_URL`) | Default; same-origin cookies / SSE / EventSource work out of the box |
| `bundled` | `bundled`        | `dist/apps/web` synced into the APK (`https://localhost`)    | Offline-capable build; see caveats in [docs/build.md](docs/build.md) |

The bundled mode loads the local web bundle and talks to the discovered server with a
Bearer session token held in native secure storage (single-address discovery through
`GET /api/v1/server-info`). The API bakes in exact CORS / Better Auth trust for
`https://localhost` and `capacitor://localhost` (no wildcard, no env change), and the
notification stream is read with `fetch` so the token travels in the `Authorization`
header, never in the URL. Do not enable CapacitorHttp: it breaks `fetch` SSE streaming
and notification SSE.

Device builds must bundle `capacitor-secure-storage-plugin` (Android Keystore-backed);
the web runtime loads it lazily and fails closed (no plaintext localStorage) when it is
absent.

After one successful online app launch, bundled Task can start offline using the
unexpired session summary in native secure storage. The summary is scoped to the
selected server, profile and Bearer token. Only a network failure permits recovery.
A rejected or empty session requires signing in again. Sign-out clears the summary
and keeps pending Task edits in the account's SQLite file.

## Reminders and guest data

The bundled app starts local reminders for both signed-in and guest profiles. Allow
notifications in the mobile settings. For a future timed calendar event, open its
details and select **Remind me on this device at the start**. That choice stays on
this device and follows the event's start time. All-day events have no start alarm.

Task and Goal plans and the next eligible Routine deadline move to Android when
the app goes into the background. Calendar alarms remain active in the foreground.
The native queue holds the earliest 200 reminders per database and 400 in total.
Android can delay inexact alarms during idle periods. Alarms more than 30 minutes
late are dropped. Reboot restores future alarms. Force-stopping the app can prevent
delivery until it is opened again. No permanent background service is required.

Guest import checkpoints are scoped to the target database. A retry checks that
the mapped rows still exist under the signed-in identity. The guest copy stays on
the device, including when an upload is still pending.

## Nx targets (manual only)

Android targets are **not** part of the default `check` / CI lanes: CI has no JDK or
Android SDK, so these targets are explicit and manual.

```bash
# Sync Capacitor config + web assets (remote mode)
pnpm nx run mobile-capacitor:sync

# Sync in bundled mode (dist/apps/web -> android/app/src/main/assets/public)
pnpm nx run mobile-capacitor:sync:bundled

# Release safety gate (webContentsDebuggingEnabled must be false)
pnpm nx run mobile-capacitor:check-release-config

# Build APKs (requires JDK 21 + Android SDK 37 on the machine, see docs/build.md)
pnpm nx run mobile-capacitor:build-android-debug
pnpm nx run mobile-capacitor:build-android-release

# Open the android/ project in Android Studio
pnpm nx run mobile-capacitor:open-android
```

## Layout

```
apps/mobile-capacitor/
  capacitor.config.ts        # appId, mode switch, android WebView flags
  android/                   # Capacitor Android project (generated + committed baseline)
    app/src/main/            # AndroidManifest, MainActivity, res (icons/splash)
    app/src/debug/           # debug-only manifest overlay (android:debuggable=true)
  scripts/                   # sync, build and release-safety helpers
  docs/build.md              # toolchain, build, install, signing, mode switching
  docs/mobile-retirement.md         # apps/mobile deprecation and retirement criteria
```

## Release safety

`android.webContentsDebuggingEnabled` is pinned to `false` in `capacitor.config.ts`, and
`node ./apps/mobile-capacitor/scripts/check-release-config.mjs` fails the build/CI when a
change tries to turn it back on for Release. Debug builds still allow
`chrome://inspect` through the debug-only manifest overlay, not through the shared config.

## Plugin registration

`cap sync android` must register all five Capacitor plugins (`@capacitor/app`,
`@capacitor/status-bar`, `@capacitor-community/sqlite`, `@powersync/capacitor`,
`capacitor-secure-storage-plugin`) into `capacitor.plugins.json`,
`capacitor.settings.gradle` and `app/capacitor.build.gradle`.
`node ./apps/mobile-capacitor/scripts/check-plugin-registration.mjs` is the CI gate
(`memoflow:governance-check`) for that list and fails when any plugin is silently skipped.

`@powersync/capacitor@0.10.3` is applied through the repository pnpm patch
`patches/@powersync__capacitor@0.10.3.patch` (registered under
`patchedDependencies` in `pnpm-workspace.yaml` / `pnpm-lock.yaml`). The patch makes two
minimal fixes: it adds the missing `./package.json` export so the Capacitor CLI can read the
plugin's `package.json#capacitor` metadata (otherwise the plugin is silently skipped), and it
migrates the plugin's `android/build.gradle` release `proguardFiles` from
`proguard-android.txt` to `proguard-android-optimize.txt` because AGP 9 rejects the former.
Remove the patch once upstream ships both fixes in a release.

## Bundled sessions and reminders

A bundled session opens a separate database for each server, profile and identity.
Guest import reads allowlisted business tables and PowerSync views. It rechecks the
guest and destination account during retries. The app reports synchronization only
after the connection is live and the upload queue is empty.

Android schedules up to 200 future reminders per identity and 400 across all
identities. Delivery uses inexact idle alarms, so battery restrictions can delay
notifications. Reboot restores future alarms. Logout retracts pending alarms and
removes delivered notifications for the departing session. A failed schedule change
leaves the switch at its previous value.

For device verification, use a disposable guest and test account. Create an offline
task, restart the app, import it, and retry the import. Verify that only one copy
appears. Schedule a reminder, lock the screen, then verify delivery. Repeat with a
second reminder and log out before it is due. Verify that the first notification
disappears and the second never appears.
