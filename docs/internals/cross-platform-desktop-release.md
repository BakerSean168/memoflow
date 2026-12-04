---
tags:
  - architecture
  - desktop
  - release
  - windows
  - linux
  - macos
description: MemoFlow Desktop Windows、Linux、macOS Intel/Apple Silicon 构建、签名、资产与更新契约
created: 2026-09-02T16:15:00+08:00
updated: 2026-12-04T00:00:00+08:00
---

# Cross-platform Desktop Release Contract

## 1. Scope

This document governs release-time packaging and packaged-runtime acceptance for MemoFlow Desktop. It does not change cloud/server deployment.

## 2. Required platform set

| Key           | Native runner       | Electron Builder args            | Primary assets                         |
| ------------- | ------------------- | -------------------------------- | -------------------------------------- |
| `windows-x64` | Windows x64         | `--win nsis --x64`               | Setup `.exe`, blockmap, `latest.yml`   |
| `linux-x64`   | Ubuntu x64          | `--linux AppImage deb rpm --x64` | AppImage, deb, rpm, `latest-linux.yml` |
| `macos-x64`   | macOS Intel         | `--mac dmg zip --x64`            | architecture-named dmg/zip             |
| `macos-arm64` | macOS Apple Silicon | `--mac dmg zip --arm64`          | architecture-named dmg/zip             |

The runner architecture is part of evidence; package architecture is not inferred only from the file extension.

## 3. Naming

Artifact names must be globally unique across the matrix:

```text
MemoFlow-Windows-x64-<version>-Setup.exe
MemoFlow-Linux-x64-<version>.AppImage
MemoFlow-Linux-x64-<version>.deb
MemoFlow-Linux-x64-<version>.rpm
MemoFlow-macOS-x64-<version>.dmg
MemoFlow-macOS-x64-<version>.zip
MemoFlow-macOS-arm64-<version>.dmg
MemoFlow-macOS-arm64-<version>.zip
```

The exact accepted names may remain compatible with existing Windows/Linux updater metadata during migration. macOS must include `${arch}` immediately because two architectures are produced in one release.

## 4. Build contract

Every platform build must:

1. check out the exact release SHA with sufficient Git history for the release contract;
2. verify release version identity before packaging;
3. install the frozen pnpm lockfile;
4. run Desktop typecheck/test/build or consume exact verified build inputs where portable;
5. package on a native runner;
6. record OS, architecture, runner image, Node/pnpm/Electron Builder versions and signing mode;
7. upload assets under a platform-specific artifact name;
8. never publish directly from the matrix child.

A single upload/postflight job downloads all children, validates coverage and names, builds the manifest, then uploads to the existing Draft Release.

### 4.1 Packaged-runtime gate

A package is not release evidence merely because Electron Builder produced files. Every native matrix child must launch the exact packaged executable and prove renderer readiness through the shared Playwright packaged smoke. The receipt is written only after this gate passes.

Linux has an additional installed-package boundary: after the packaged executable passes, the `.deb` must be installed with APT and the smoke must run again from `/opt/MemoFlow/memoflow`. The Linux receipt therefore records `installed-deb`, while Windows records `packaged-exe` and macOS records `packaged-app`.

The Linux smoke must run with a real Freedesktop Secret Service provider. CI creates an ephemeral D-Bus session and GNOME Keyring; `basic_text`, `safeStorage.setUsePlainTextEncryption(true)` and `--password-store=basic` are not valid release-test substitutions.

### 4.2 Packaged Linux native resources

Worker paths and native extensions that Electron unpacks must be resolved from `app.asar.unpacked` at runtime. In particular, PowerSync Worker URLs must not be allowed to carry an `app.asar/...` path into SQLite native-extension loading.

### 4.3 Secure storage boundary

MemoFlow uses OS-backed Electron `safeStorage` when a secure provider is available. Linux rejects the Chromium `basic_text` backend and `v10` ciphertext for Profile keys and cloud sessions. On WSL, where a Linux Secret Service is commonly absent, MemoFlow may bridge to Windows CurrentUser DPAPI through WSL interoperability; that ciphertext has an explicit MemoFlow envelope and is never treated as the Linux `basic_text` fallback.

## 5. macOS trust policy

MemoFlow supports two explicit release states:

- `unsigned-pilot`: current default; x64/arm64 artifacts are for internal/manual installation only and the manifest must say so;
- `signed-notarized`: opt-in trusted-public mode, activated only by explicit release policy plus protected Apple credentials.

The signed path is implemented, but as of 2026-09-06 the GitHub repository/environments contain no Apple Developer certificate/notarization secrets, so no signed/notarized release has been accepted. Absence of credentials must never masquerade as signed output.

Signed mode proves the full download trust chain rather than only the inner app:

1. Developer ID Application signs the app with hardened runtime;
2. the app is notarized and stapled;
3. the DMG is Developer-ID signed;
4. the final DMG bytes are submitted to Apple notarization, must return `Accepted`, and are stapled;
5. an independent verifier requires `codesign`, `stapler validate`, and Gatekeeper `Notarized Developer ID` acceptance for both app and DMG, plus the requested executable architecture;
6. only then may the platform receipt declare `signingState=signed-notarized`.

The DMG signed path disables pre-staple DMG update metadata because stapling mutates the disk-image bytes. macOS automatic updater/feed readiness remains a separate future acceptance; trusted manual-download signing does not implicitly enable auto-update.

## 6. Validation

Postflight rejects:

- missing required platform;
- duplicate asset basename;
- zero-size or unhashable asset;
- macOS artifact without architecture in name;
- architecture mismatch between platform receipt and package name;
- unknown signing state;
- update metadata referring to a missing file;
- asset version not equal to release tag version;
- platform receipt missing `runtimeValidation.status = passed`;
- runtime validation method other than `packaged-electron-playwright`;
- Linux receipt not proving the installed `.deb` executable;
- Linux packaged smoke using an insecure `basic_text`/`v10` secret-storage fallback.

## 7. Acceptance evidence

The first V3 cross-platform release is accepted only when the Published GitHub Release contains:

- Windows x64 installer;
- Linux x64 AppImage/deb/rpm;
- macOS x64 dmg/zip;
- macOS arm64 dmg/zip;
- Desktop manifest with all four platform receipts;
- SHA256SUMS covering every published Desktop asset;
- no duplicate names;
- exact tag/SHA identity;
- schema-v2 platform receipts containing packaged-runtime evidence for all four platforms.

## 8. Routine local generation rollout gate

Desktop generates Routine reminders locally from synced definitions and completion facts; the cloud Routine generation lane is retired regardless of this switch. Rollout control is therefore a per-identity allow-list rather than a global feature toggle. `MEMOFLOW_ROUTINE_LOCAL_ACCOUNTS` is a comma-separated list of local owner ids; it must stay empty in any build that is not explicitly enabled for an account. Enabling an identity is a staged release action, not a test or development action.

Before an identity is added:

1. The isolated real-Desktop acceptance in `apps/desktop/e2e/notification-attention.spec.mts` must pass on the candidate build. It creates a temporary local Profile, enables only that Profile's owner id, and verifies: offline due → visible card with a durable `CUSTOM_PRESENTED` acknowledgement → completion → next round; a notification renderer reconnect destroys the stale always-on-top window; and disabling the Routine preference stops further occurrences and popups.
2. `apps/desktop/src/main/services/custom-notification.manager.spec.ts` must keep passing for presentation ACK, stale-window teardown (`reload`, `profile-switch`, `process-gone`) and idempotent retry.
3. No legacy Routine invocation, requested message or dispatch may remain claimable for the identity. Task/Goal scheduling lanes are unaffected and must not be used as Routine evidence.

Record the candidate build SHA, both test commands and their results on the Issue/PR that enables the identity. Add accounts in small batches; do not batch-enable the next accounts until the previous batch's evidence exists.

Rollback: remove the identity from the allow-list and restart the Desktop (or force a Profile reactivation). The local durable runtime then stops generating for that identity, while already-synced definitions, completion facts and history stay readable. Do not re-enable the retired cloud Routine lane as a fallback, and do not downgrade the Desktop to a pre-retirement build while the account is active. A card visible at the moment of the switch closes through the normal profile teardown path; an Open local occurrence is adopted idempotently if the identity is re-enabled, so rollback does not create a second business item.

## 9. Desktop cloud-detachment activation gate

A merged change, a successful scheduling invocation, or an HTTP success response is not activation evidence. Keep the Desktop O1 Task, O2 Goal, O3 notification and O6 Profile-import paths off for real accounts until each applicable check below passes in isolated profiles against the candidate revision. Do not run Nightly, Promote or production deployment to obtain these receipts.

| Lane              | Evidence required before enabling real accounts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1 Task / O2 Goal | Use the existing durable sweep with the selected identity's synced cutover. Exercise offline definition create/edit, due time, visible Desktop card and its durable renderer acknowledgement, completion/withdrawal, and restart/wake. Reconcile identical logical consumption across independent Desktop instances. With all Desktops offline Web may wait; after restart only the latest still-active missed reminder is eligible. Multiple Desktop machines can present at once under partition; do not introduce a reminder-device authority. |
| O3 notifications  | Exercise old pending/running work at cutover, one producer for each logical request, Web shared InApp ownership, Desktop local fact and dispatch, expiry/cancellation, and scoped rollback. Verify the real renderer acknowledgement and absence of cross-scope duplicate delivery; a generic native smoke does not prove these business paths.                                                                                                                                                                                                   |
| O6 Profile import | Check all nine owners, including schema-present AI/Mastra and Repository sources, on a production-shaped isolated schema. Require a fresh checkpoint before plan/stage, revision-fenced atomically accepted batch, replicated receipt and Owner manifests, and unchanged source and password authorization before an opted-in deletion. Verify stale/unknown proofs, crash and reconnect, an ambiguous old journal, and unsupported capabilities. Confirm imported historical reminders do not replay.                                            |

The isolated Desktop notification PR workflow reuses the existing Electron acceptance and records real renderer acknowledgements with a temporary Linux Secret Service and no production access. It is not a release workflow or Windows installed-build proof. Pair those results with the Task/Goal shared-sweep, notification scope and Profile sync suites; list any remaining end-to-end gaps explicitly rather than promoting the smoke result. O4 Routine uses its own gate above; O5 account closure/deletion and cloud MCP remain unchanged.

Take an independent snapshot and confirm legacy client compatibility before each activation. Close or roll back only the affected lane, keep already accepted logical receipts and import sources intact, and do not silently reactivate an older engine. Activation requires a separate explicit approval and a new review of these receipts.
