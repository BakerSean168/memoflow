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
| `bundled` | `bundled`        | `apps/web/dist` synced into the APK (`https://localhost`)    | Offline-capable build; see caveats in [docs/build.md](docs/build.md) |

The bundled mode loads the local web bundle, but calls to the hosted API from
`https://localhost` currently hit CORS / Better Auth `trustedOrigins` restrictions. Do
not enable CapacitorHttp to work around it: it breaks `fetch` SSE streaming and
`EventSource`. The production plan is to reach M1 using the bundled mode once the server
trusts the local origin, while `remote` remains the working fallback.

## Nx targets (manual only)

Android targets are **not** part of the default `check` / CI lanes: CI has no JDK or
Android SDK, so these targets are explicit and manual.

```bash
# Sync Capacitor config + web assets (remote mode)
pnpm nx run mobile-capacitor:sync

# Sync in bundled mode (apps/web/dist -> android/app/src/main/assets/public)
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
