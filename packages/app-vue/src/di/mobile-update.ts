import type { InjectionKey } from 'vue';
import type { AndroidUpdateAsset } from '@memoflow/desktop-contracts/update-release-policy';

/** Update channels the Android shell can follow (mirrors the Desktop feed). */
export type MobileUpdateChannel = 'stable' | 'nightly';

/**
 * A release discovered on the GitHub release feed, normalized for the mobile
 * shell. `asset` is the verified APK asset selected by the shared release
 * policy (fixed `MemoFlow-Android-<version>.apk` naming).
 */
export interface MobileUpdateReleaseView {
  readonly version: string;
  readonly tagName: string;
  readonly channel: MobileUpdateChannel;
  readonly publishedAt: string | null;
  readonly releaseNotes: string | null;
  readonly releaseUrl: string | null;
  readonly asset: AndroidUpdateAsset;
  readonly assetUrl: string;
  readonly checksumUrl: string | null;
  readonly checksumSha256: string | null;
}

export type MobileUpdateFailureCode =
  | 'network-unavailable'
  | 'feed-unavailable'
  | 'download-failed'
  | 'checksum-mismatch'
  | 'insufficient-storage'
  | 'permission-denied'
  | 'install-unavailable'
  | 'permission-not-granted'
  | 'verification-failed'
  | 'unknown';

export interface MobileUpdateFailureView {
  readonly code: MobileUpdateFailureCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface MobileUpdateProgressView {
  readonly bytesDownloaded: number;
  readonly totalBytes: number;
  readonly percent: number;
}

/**
 * Canonical renderer-safe snapshot of the Android self-update state. The
 * discriminant owns field validity: UI code must switch on `type` and never
 * reconstruct state from independent booleans.
 */
export type MobileUpdateSnapshotView =
  | {
      readonly type: 'idle';
      readonly currentVersion: string | null;
      readonly channel: MobileUpdateChannel | null;
    }
  | {
      readonly type: 'checking';
      readonly currentVersion: string | null;
      readonly channel: MobileUpdateChannel | null;
    }
  | {
      readonly type: 'up-to-date';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly checkedAt: string;
    }
  | {
      readonly type: 'available';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly ignored: boolean;
    }
  | {
      readonly type: 'downloading';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly progress: MobileUpdateProgressView;
    }
  | {
      readonly type: 'downloaded';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly artifactId: string;
    }
  | {
      readonly type: 'permission-required';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly artifactId: string;
    }
  | {
      readonly type: 'installing';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly artifactId: string;
    }
  | {
      readonly type: 'install-ready';
      readonly currentVersion: string;
      readonly channel: MobileUpdateChannel;
      readonly release: MobileUpdateReleaseView;
      readonly artifactId: string;
    }
  | {
      readonly type: 'failed';
      readonly currentVersion: string | null;
      readonly channel: MobileUpdateChannel | null;
      readonly operation: 'check' | 'download' | 'verify' | 'install';
      readonly failure: MobileUpdateFailureView;
      readonly release: MobileUpdateReleaseView | null;
      readonly retryable: boolean;
    };

export interface MobileUpdateStartupView {
  /** True when a throttled background check actually ran. */
  readonly checked: boolean;
  readonly snapshot: MobileUpdateSnapshotView;
}

/**
 * Host-neutral mobile self-update capability exposed to the mobile shell UI.
 *
 * Plain web hosts and Desktop omit this key entirely; the Android bundled
 * shell provides the native-plugin-backed adapter. The port deliberately
 * contains no Capacitor, download, intent or file-system concepts.
 */
export interface MobileUpdatePort {
  getSnapshot(): MobileUpdateSnapshotView;
  subscribe(listener: (snapshot: MobileUpdateSnapshotView) => void): () => void;
  /** Explicit user check (settings): always runs, returns the resulting snapshot. */
  check(): Promise<MobileUpdateSnapshotView>;
  /** Launch-time check, silently skipped while the throttle window is open. */
  checkOnStartup(): Promise<MobileUpdateStartupView>;
  /** Start (or resume) downloading the release APK. Returns the resulting snapshot. */
  download(): Promise<MobileUpdateSnapshotView>;
  /** Cancel an in-flight download and delete the partial file. */
  cancelDownload(): Promise<MobileUpdateSnapshotView>;
  /**
   * Verify the downloaded artifact (size + checksum when available) and open
   * the system installer. When the "install unknown apps" permission is not
   * granted the resulting snapshot is `permission-required` (nothing installed).
   */
  install(): Promise<MobileUpdateSnapshotView>;
  /** Re-check the "install unknown apps" permission after returning from settings. */
  resolveInstallPermission(): Promise<MobileUpdateSnapshotView>;
  /** Open the system settings page that grants "install unknown apps". */
  openInstallPermissionSettings(): Promise<boolean>;
  /** Hide the launch prompt for this version until a newer one is found. */
  ignoreVersion(version: string): void;
  /** Dismiss the launch prompt for now (it may be shown again next launch). */
  dismissPrompt(): void;
  /** Whether the launch prompt for the current available release should be visible. */
  shouldShowPrompt(): boolean;
}

export const MOBILE_UPDATE_PORT_KEY: InjectionKey<MobileUpdatePort> = Symbol('MobileUpdatePort');
