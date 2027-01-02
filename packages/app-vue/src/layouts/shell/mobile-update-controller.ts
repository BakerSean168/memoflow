/**
 * Android in-app self-update controller (Issue #2004).
 *
 * Host-neutral state machine behind `MobileUpdatePort`: the Android shell's
 * `MobileUpdateService` (apps/web) and the shared UI (banner + settings
 * section) both go through this controller, so throttling, ignored versions,
 * download progress, verification and install hand-off behave identically no
 * matter which surface triggered the action.
 *
 * Channel / version / asset rules come from the shared policy module that the
 * Desktop updater also uses; nothing channel-related is re-implemented here.
 */
import type {
  MobileUpdateChannel,
  MobileUpdateFailureCode,
  MobileUpdatePort,
  MobileUpdateProgressView,
  MobileUpdateReleaseView,
  MobileUpdateSnapshotView,
  MobileUpdateStartupView,
} from '../../di/mobile-update';
import {
  addIgnoredReleaseVersion,
  computeMobileUpdatePercent,
  isIgnoredReleaseVersion,
  MOBILE_UPDATE_CHECK_THROTTLE_MS,
  MOBILE_UPDATE_STORAGE_KEYS,
  parseIgnoredVersions,
  resolveMobileUpdateChannel,
  shouldRunMobileUpdateStartupCheck,
  type MobileUpdateDownloadFailureCode,
  type MobileUpdateFailure,
} from './mobile-update-state';

/**
 * Native bridge for the Android self-update. The Android shell backs this with
 * the open-source `cordova-plugin-apkupdater` plugin's `window.ApkUpdater`
 * global (adapted in apps/web/src/platform/mobile/update/native.ts); there is
 * no bespoke native plugin anymore.
 */
export interface MobileUpdateBridge {
  /** The installed app version (`versionName`) or `null` when unknown. */
  getAppVersion(): Promise<string | null>;
  /** Latest release on the channel, or `null` when the channel has no complete release. */
  fetchLatestRelease(channel: MobileUpdateChannel): Promise<unknown>;
  /** Downloads the APK to app-internal storage, verifying digest when provided. */
  downloadUpdate(input: {
    readonly version: string;
    readonly url: string;
    readonly sha256: string | null;
    readonly expectedSize: number;
    readonly fileName: string;
  }): Promise<{ readonly artifactId: string; readonly path?: string }>;
  cancelDownload(): Promise<void>;
  deleteArtifact(artifactId: string): Promise<void>;
  /** Size + optional digest verification of the downloaded artifact. */
  verifyArtifact(input: { readonly artifactId: string; readonly expectedSize: number }): Promise<{
    readonly verified: boolean;
    readonly actualSize?: number;
    readonly actualSha256?: string | null;
  }>;
  getInstallPermissionState(): Promise<{ readonly granted: boolean }>;
  openInstallPermissionSettings(): Promise<boolean>;
  /** Opens the system installer for the verified artifact (FileProvider + ACTION_VIEW). */
  installArtifact(input: { readonly artifactId: string }): Promise<void>;
  addListener(
    eventName: 'downloadProgress' | 'installResult',
    listener: (event: unknown) => void,
  ): Promise<{ remove(): Promise<void> | void }> | { remove(): Promise<void> | void };
}

export interface MobileUpdateControllerOptions {
  readonly bridge: MobileUpdateBridge | undefined;
  /** Key-value persistence for the throttle timestamp and ignored versions. */
  readonly storage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  readonly now?: () => number;
  readonly throttleMs?: number;
}

const ALL_FAILURE_CODES: readonly MobileUpdateDownloadFailureCode[] = [
  'network-unavailable',
  'feed-unavailable',
  'download-failed',
  'checksum-mismatch',
  'insufficient-storage',
  'permission-denied',
  'install-unavailable',
  'permission-not-granted',
  'verification-failed',
  'unknown',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeReleaseView(raw: unknown): MobileUpdateReleaseView | null {
  if (!isRecord(raw)) return null;
  const version = stringOrNull(raw.version);
  const tagName = stringOrNull(raw.tagName);
  const assetUrl = stringOrNull(raw.assetUrl);
  const asset = isRecord(raw.asset) ? raw.asset : null;
  const assetName = asset ? stringOrNull(asset.name) : null;
  const assetSize = asset && typeof asset.size === 'number' ? asset.size : null;
  if (!version || !tagName || !assetUrl || !assetName || assetSize === null || assetSize <= 0) {
    return null;
  }
  const channel: MobileUpdateChannel = raw.channel === 'nightly' ? 'nightly' : 'stable';
  return {
    version,
    tagName,
    channel,
    publishedAt: stringOrNull(raw.publishedAt),
    releaseNotes: typeof raw.releaseNotes === 'string' ? raw.releaseNotes : null,
    releaseUrl: stringOrNull(raw.releaseUrl),
    asset: {
      name: assetName,
      size: assetSize,
      digestSha256: stringOrNull(asset?.digestSha256),
      checksumName: stringOrNull(asset?.checksumName),
      checksumSize: asset && typeof asset.checksumSize === 'number' ? asset.checksumSize : null,
    },
    assetUrl,
    checksumUrl: stringOrNull(raw.checksumUrl),
    checksumSha256: stringOrNull(raw.checksumSha256),
  };
}

function classifyBridgeFailure(error: unknown): MobileUpdateFailure {
  let code: MobileUpdateDownloadFailureCode = 'unknown';
  let detail = '';
  if (isRecord(error)) {
    const rawCode = typeof error.code === 'string' ? error.code : '';
    if (ALL_FAILURE_CODES.includes(rawCode as MobileUpdateDownloadFailureCode)) {
      code = rawCode as MobileUpdateDownloadFailureCode;
    }
    // Read only a non-raw detail token; the localized message is resolved from
    // `code` by the presentation layer (never surface a native `message` here).
    if (typeof error.detail === 'string') detail = error.detail;
  } else if (typeof error === 'string') {
    detail = error;
  }
  return {
    code,
    message: detail.trim() || code,
    retryable: code !== 'feed-unavailable',
  };
}

function failureSnapshot(
  operation: 'check' | 'download' | 'verify' | 'install',
  failure: MobileUpdateFailure,
  context: {
    readonly currentVersion: string | null;
    readonly channel: MobileUpdateChannel | null;
    readonly release: MobileUpdateReleaseView | null;
  },
): MobileUpdateSnapshotView {
  return {
    type: 'failed',
    currentVersion: context.currentVersion,
    channel: context.channel,
    operation,
    failure: { code: failure.code, message: failure.code, retryable: failure.retryable },
    release: context.release,
    retryable: failure.retryable,
  };
}

function progressFromEvent(raw: unknown, fallbackTotal: number): MobileUpdateProgressView | null {
  if (!isRecord(raw)) return null;
  const downloaded = raw.bytesDownloaded;
  const total = raw.totalBytes;
  if (typeof downloaded !== 'number' || !Number.isFinite(downloaded) || downloaded < 0) return null;
  const totalBytes =
    typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : fallbackTotal;
  return {
    bytesDownloaded: Math.floor(downloaded),
    totalBytes,
    percent: computeMobileUpdatePercent(downloaded, totalBytes),
  };
}

/**
 * Create the host-neutral Android update controller implementing
 * `MobileUpdatePort`. When `bridge` is absent (plain web / plugin missing)
 * the port stays inert and `checkOnStartup` reports `checked: false`.
 */
export function createMobileUpdateController(
  options: MobileUpdateControllerOptions,
): MobileUpdatePort {
  const {
    bridge,
    storage,
    now = () => Date.now(),
    throttleMs = MOBILE_UPDATE_CHECK_THROTTLE_MS,
  } = options;
  const listeners = new Set<(snapshot: MobileUpdateSnapshotView) => void>();
  let snapshot: MobileUpdateSnapshotView = { type: 'idle', currentVersion: null, channel: null };
  let currentVersionInternal: string | null = null;
  let channelInternal: MobileUpdateChannel | null = null;
  let ignoredVersions: readonly string[] = [];
  let dismissedPrompt = false;
  let inFlightCheck: Promise<MobileUpdateSnapshotView> | null = null;
  let inFlightInstall: Promise<MobileUpdateSnapshotView> | null = null;
  let activeDownload: { readonly release: MobileUpdateReleaseView } | null = null;
  let activeArtifact: {
    readonly artifactId: string;
    readonly release: MobileUpdateReleaseView;
  } | null = null;
  let progressListenersAttached = false;

  function emit(next: MobileUpdateSnapshotView): MobileUpdateSnapshotView {
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Listener failures stay local to that listener.
      }
    }
    return next;
  }

  function readIgnored(): readonly string[] {
    try {
      return parseIgnoredVersions(
        storage?.getItem(MOBILE_UPDATE_STORAGE_KEYS.ignoredVersions) ?? null,
      );
    } catch {
      return [];
    }
  }

  function writeIgnored(next: readonly string[]): void {
    try {
      storage?.setItem(MOBILE_UPDATE_STORAGE_KEYS.ignoredVersions, JSON.stringify(next));
    } catch {
      // Best-effort persistence; the in-memory list still applies this session.
    }
  }

  function readLastCheckAt(): number | null {
    try {
      const raw = storage?.getItem(MOBILE_UPDATE_STORAGE_KEYS.lastCheckAt);
      if (!raw) return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  function writeLastCheckAt(at: number): void {
    try {
      storage?.setItem(MOBILE_UPDATE_STORAGE_KEYS.lastCheckAt, String(at));
    } catch {
      // Best-effort persistence.
    }
  }

  ignoredVersions = readIgnored();

  function baseContext(): {
    readonly currentVersion: string | null;
    readonly channel: MobileUpdateChannel | null;
  } {
    return { currentVersion: currentVersionInternal, channel: channelInternal };
  }

  function releaseOf(state: MobileUpdateSnapshotView): MobileUpdateReleaseView | null {
    return 'release' in state ? state.release : null;
  }

  async function resolveCurrentVersion(): Promise<string | null> {
    if (currentVersionInternal) return currentVersionInternal;
    if (!bridge) return null;
    try {
      const version = await bridge.getAppVersion();
      if (typeof version === 'string' && version.trim().length > 0) {
        currentVersionInternal = version.trim();
        channelInternal = resolveMobileUpdateChannel(currentVersionInternal);
      }
    } catch {
      // Unknown version: treat as unavailable rather than guessing.
    }
    return currentVersionInternal;
  }

  function ensureNativeEvents(): void {
    if (progressListenersAttached || !bridge) return;
    progressListenersAttached = true;
    try {
      void Promise.resolve(
        bridge.addListener('downloadProgress', (event) => {
          if (!activeDownload || snapshot.type !== 'downloading') return;
          const progress = progressFromEvent(event, snapshot.progress.totalBytes);
          if (!progress) return;
          emit({ ...snapshot, progress });
        }),
      ).catch(() => undefined);
      void Promise.resolve(
        bridge.addListener('installResult', (event) => {
          if (!isRecord(event)) return;
          if (event.status !== 'cancelled') return;
          // User backed out of the system installer: keep the verified artifact
          // so they can try again without re-downloading.
          if (snapshot.type === 'installing' || snapshot.type === 'install-ready') {
            emit({ ...snapshot, type: 'install-ready' });
          }
        }),
      ).catch(() => undefined);
    } catch {
      // Event wiring is best-effort; the state machine still works without it.
    }
  }

  async function performCheck(): Promise<MobileUpdateSnapshotView> {
    const version = await resolveCurrentVersion();
    if (!bridge || !version || !channelInternal) {
      return emit(
        failureSnapshot(
          'check',
          {
            code: 'unknown',
            message: bridge ? 'Installed app version unknown' : 'Update bridge unavailable',
            retryable: true,
          },
          { ...baseContext(), release: null },
        ),
      );
    }
    emit({ type: 'checking', currentVersion: version, channel: channelInternal });
    try {
      const raw = await bridge.fetchLatestRelease(channelInternal);
      const release = normalizeReleaseView(raw);
      const checkedAtMs = now();
      writeLastCheckAt(checkedAtMs);
      if (!release) {
        return emit({
          type: 'up-to-date',
          currentVersion: version,
          channel: channelInternal,
          checkedAt: new Date(checkedAtMs).toISOString(),
        });
      }
      const ignored = isIgnoredReleaseVersion(release.version, ignoredVersions);
      return emit({
        type: 'available',
        currentVersion: version,
        channel: channelInternal,
        release,
        ignored,
      });
    } catch (error) {
      const failure = classifyBridgeFailure(error);
      writeLastCheckAt(now());
      return emit(failureSnapshot('check', failure, { ...baseContext(), release: null }));
    }
  }

  const check = async (): Promise<MobileUpdateSnapshotView> => {
    if (inFlightCheck) return inFlightCheck;
    const run = performCheck().finally(() => {
      inFlightCheck = null;
    });
    inFlightCheck = run;
    return run;
  };

  const download = async (): Promise<MobileUpdateSnapshotView> => {
    const release = releaseOf(snapshot);
    const contextBase = baseContext();
    if (!bridge || !release) {
      return emit(
        failureSnapshot(
          'download',
          { code: 'unknown', message: 'No update release selected', retryable: false },
          { ...contextBase, release: null },
        ),
      );
    }
    dismissedPrompt = false;
    ensureNativeEvents();
    activeDownload = { release };
    const currentVersion = contextBase.currentVersion ?? '';
    const channel = contextBase.channel ?? release.channel;
    emit({
      type: 'downloading',
      currentVersion,
      channel,
      release,
      progress: { bytesDownloaded: 0, totalBytes: release.asset.size, percent: 0 },
    });
    try {
      const result = await bridge.downloadUpdate({
        version: release.version,
        url: release.assetUrl,
        sha256: release.checksumSha256 ?? release.asset.digestSha256 ?? null,
        expectedSize: release.asset.size,
        fileName: release.asset.name,
      });
      activeDownload = null;
      if (!result || typeof result.artifactId !== 'string' || result.artifactId.length === 0) {
        return emit(
          failureSnapshot(
            'download',
            { code: 'download-failed', message: 'Download returned no artifact', retryable: true },
            { currentVersion, channel, release },
          ),
        );
      }
      activeArtifact = { artifactId: result.artifactId, release };
      return emit({
        type: 'downloaded',
        currentVersion,
        channel,
        release,
        artifactId: result.artifactId,
      });
    } catch (error) {
      activeDownload = null;
      return emit(
        failureSnapshot('download', classifyBridgeFailure(error), {
          currentVersion,
          channel,
          release,
        }),
      );
    }
  };

  const cancelDownload = async (): Promise<MobileUpdateSnapshotView> => {
    const release = activeDownload?.release ?? releaseOf(snapshot);
    const active = activeDownload;
    activeDownload = null;
    if (bridge) {
      try {
        await bridge.cancelDownload();
      } catch {
        // Cancellation still clears local state; native cleans partial files.
      }
      if (active) {
        try {
          await bridge.deleteArtifact(`download:${active.release.version}`);
        } catch {
          // Best-effort cleanup of the in-flight artifact slot.
        }
      }
    }
    if (release) {
      return emit({
        type: 'available',
        currentVersion: currentVersionInternal ?? '',
        channel: channelInternal ?? release.channel,
        release,
        ignored: isIgnoredReleaseVersion(release.version, ignoredVersions),
      });
    }
    return emit({ type: 'idle', ...baseContext() });
  };

  const install = async (): Promise<MobileUpdateSnapshotView> => {
    if (inFlightInstall) return inFlightInstall;
    const run = (async (): Promise<MobileUpdateSnapshotView> => {
      await resolveCurrentVersion();
      const artifact = activeArtifact;
      const release = artifact?.release ?? releaseOf(snapshot);
      const context = { ...baseContext(), release };
      if (!bridge || !release || !artifact) {
        return emit(
          failureSnapshot(
            'install',
            { code: 'unknown', message: 'No verified update package to install', retryable: false },
            context,
          ),
        );
      }
      const currentVersion = context.currentVersion ?? '';
      const channel = context.channel ?? release.channel;
      // Verify the artifact before touching the install permission: a bad
      // package must never trigger a system settings detour.
      let verified = false;
      try {
        const result = await bridge.verifyArtifact({
          artifactId: artifact.artifactId,
          expectedSize: release.asset.size,
        });
        verified = result?.verified === true;
      } catch (error) {
        const failure = classifyBridgeFailure(error);
        return emit(
          failureSnapshot(
            'verify',
            {
              code:
                failure.code === 'checksum-mismatch' ? 'checksum-mismatch' : 'verification-failed',
              message: failure.code,
              retryable: true,
            },
            context,
          ),
        );
      }
      if (!verified) {
        return emit(
          failureSnapshot(
            'verify',
            {
              code: 'verification-failed',
              message: 'Package verification failed',
              retryable: true,
            },
            context,
          ),
        );
      }
      const permission = await bridge.getInstallPermissionState().catch(() => ({ granted: false }));
      if (!permission.granted) {
        emit({
          type: 'permission-required',
          currentVersion,
          channel,
          release,
          artifactId: artifact.artifactId,
        });
        try {
          await bridge.openInstallPermissionSettings();
        } catch {
          // The UI still shows the permission explanation and a settings button.
        }
        return snapshot;
      }
      emit({
        type: 'installing',
        currentVersion,
        channel,
        release,
        artifactId: artifact.artifactId,
      });
      try {
        await bridge.installArtifact({ artifactId: artifact.artifactId });
        return emit({
          type: 'install-ready',
          currentVersion,
          channel,
          release,
          artifactId: artifact.artifactId,
        });
      } catch (error) {
        const failure = classifyBridgeFailure(error);
        const code: MobileUpdateFailureCode =
          failure.code === 'permission-not-granted'
            ? 'permission-not-granted'
            : 'install-unavailable';
        return emit(
          failureSnapshot(
            'install',
            { code, message: code, retryable: failure.retryable },
            context,
          ),
        );
      }
    })().finally(() => {
      inFlightInstall = null;
    });
    inFlightInstall = run;
    return run;
  };

  const resolveInstallPermission = async (): Promise<MobileUpdateSnapshotView> => {
    await resolveCurrentVersion();
    const artifact = activeArtifact;
    if (!bridge || !artifact) return snapshot;
    const permission = await bridge.getInstallPermissionState().catch(() => ({ granted: false }));
    if (permission.granted) return install();
    return emit({
      type: 'permission-required',
      currentVersion: currentVersionInternal ?? '',
      channel: channelInternal ?? artifact.release.channel,
      release: artifact.release,
      artifactId: artifact.artifactId,
    });
  };

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    check,

    async checkOnStartup(): Promise<MobileUpdateStartupView> {
      await resolveCurrentVersion();
      if (!bridge || !currentVersionInternal) {
        return { checked: false, snapshot };
      }
      if (!shouldRunMobileUpdateStartupCheck(readLastCheckAt(), now(), throttleMs)) {
        return { checked: false, snapshot };
      }
      await check();
      return { checked: true, snapshot };
    },

    download,
    cancelDownload,
    install,
    resolveInstallPermission,

    async openInstallPermissionSettings(): Promise<boolean> {
      if (!bridge) return false;
      try {
        return await bridge.openInstallPermissionSettings();
      } catch {
        return false;
      }
    },

    ignoreVersion(version: string): void {
      if (typeof version !== 'string' || version.length === 0) return;
      ignoredVersions = addIgnoredReleaseVersion(version, ignoredVersions);
      writeIgnored(ignoredVersions);
      if (snapshot.type === 'available' && snapshot.release.version === version) {
        emit({ ...snapshot, ignored: true });
      }
    },

    dismissPrompt(): void {
      dismissedPrompt = true;
    },

    shouldShowPrompt(): boolean {
      return snapshot.type === 'available' && !snapshot.ignored && !dismissedPrompt;
    },
  };
}
