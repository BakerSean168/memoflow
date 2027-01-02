/**
 * Android in-app self-update model (Issue #2004).
 *
 * The WebView shell speaks to the native updater through the
 * `MobileUpdateBridge` seam. On Android that native side is the open-source
 * `cordova-plugin-apkupdater` plugin (`window.ApkUpdater`, adapted in
 * apps/web/src/platform/mobile/update/native.ts) — there is no bespoke Java
 * plugin anymore. Everything user-visible — state machine, start-up
 * throttle, ignored versions, download progress throttling, error
 * classification and install verification — lives here so it is unit-testable
 * without a device; the native plugin only moves bytes and opens the installer.
 *
 * Channel / release / asset rules are not re-defined here: they come from the
 * shared `@memoflow/desktop-contracts/update-release-policy` module that the
 * Desktop updater also uses.
 */
import {
  resolveUpdateChannelForVersion,
  type AndroidUpdateAsset,
} from '@memoflow/desktop-contracts/update-release-policy';
import type { MobileUpdateChannel } from '../../di/mobile-update';

export type MobileUpdateDownloadFailureCode =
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

export interface MobileUpdateFailure {
  readonly code: MobileUpdateDownloadFailureCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface MobileUpdateRelease {
  readonly version: string;
  readonly tagName: string;
  readonly channel: MobileUpdateChannel;
  readonly publishedAt: string | null;
  readonly notes: string | null;
  readonly releaseUrl: string | null;
  readonly asset: AndroidUpdateAsset;
  readonly assetUrl: string;
  readonly checksumUrl: string | null;
  readonly checksumSha256: string | null;
}

export interface MobileUpdateProgress {
  readonly bytesDownloaded: number;
  readonly totalBytes: number;
  readonly percent: number;
}

export type MobileUpdateState =
  | { readonly type: 'idle' }
  | { readonly type: 'checking' }
  | {
      readonly type: 'up-to-date';
      readonly checkedAt: string;
      readonly currentVersion: string;
    }
  | {
      readonly type: 'available';
      readonly release: MobileUpdateRelease;
      readonly ignored: boolean;
    }
  | {
      readonly type: 'downloading';
      readonly release: MobileUpdateRelease;
      readonly progress: MobileUpdateProgress;
    }
  | {
      readonly type: 'downloaded';
      readonly release: MobileUpdateRelease;
      readonly artifactId: string;
    }
  | {
      readonly type: 'permission-required';
      readonly release: MobileUpdateRelease;
      readonly artifactId: string;
    }
  | {
      readonly type: 'installing';
      readonly release: MobileUpdateRelease;
      readonly artifactId: string;
    }
  | {
      readonly type: 'install-ready';
      readonly release: MobileUpdateRelease;
      readonly artifactId: string;
    }
  | {
      readonly type: 'failed';
      readonly operation: 'check' | 'download' | 'verify' | 'install';
      readonly failure: MobileUpdateFailure;
      readonly release: MobileUpdateRelease | null;
      readonly retryable: boolean;
    };

export interface MobileUpdateSnapshot {
  readonly state: MobileUpdateState;
  readonly currentVersion: string;
  readonly channel: MobileUpdateChannel | null;
}

/** Outcome of the launch-time throttled check. */
export interface MobileUpdateStartupResult {
  readonly checked: boolean;
  readonly snapshot: MobileUpdateSnapshot;
}

export const MOBILE_UPDATE_CHECK_THROTTLE_MS = 6 * 60 * 60 * 1000;

export const MOBILE_UPDATE_STORAGE_KEYS = {
  lastCheckAt: 'memoflow.mobile.update.last-check-at.v1',
  ignoredVersions: 'memoflow.mobile.update.ignored-versions.v1',
} as const;

const FAILURE_CODES: readonly MobileUpdateDownloadFailureCode[] = [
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

export function isMobileUpdateFailureCode(code: unknown): code is MobileUpdateDownloadFailureCode {
  return typeof code === 'string' && (FAILURE_CODES as readonly string[]).includes(code);
}

export function isRetryableMobileUpdateFailure(code: MobileUpdateDownloadFailureCode): boolean {
  return code !== 'feed-unavailable';
}

/** Deterministic, user-facing failure constructed from a classified code. */
export function createMobileUpdateFailure(
  code: MobileUpdateDownloadFailureCode,
  message: string,
): MobileUpdateFailure {
  return {
    code,
    message: message.trim() || code,
    retryable: isRetryableMobileUpdateFailure(code),
  };
}

/**
 * Normalize a native bridge failure (thrown or returned) into a bounded
 * failure. Unknown error codes never leak native stack traces or payloads.
 */
export function normalizeMobileUpdateFailure(
  raw: unknown,
  fallbackCode: MobileUpdateDownloadFailureCode = 'unknown',
): MobileUpdateFailure {
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const code = isMobileUpdateFailureCode(record.code) ? record.code : fallbackCode;
    const message = typeof record.message === 'string' ? record.message : '';
    return createMobileUpdateFailure(code, message);
  }
  if (raw instanceof Error) {
    return createMobileUpdateFailure(fallbackCode, raw.message);
  }
  if (typeof raw === 'string') {
    return createMobileUpdateFailure(fallbackCode, raw);
  }
  return createMobileUpdateFailure(fallbackCode, '');
}

/**
 * The release channel the installed version follows. Same rule as the Desktop
 * updater: a Nightly build follows Nightly, everything else follows Stable.
 * Returns `null` when the installed version is unknown.
 */
export function resolveMobileUpdateChannel(version: string | null): MobileUpdateChannel | null {
  if (!version) return null;
  return resolveUpdateChannelForVersion(version) === 'nightly' ? 'nightly' : 'stable';
}

/** A release is ignorable when the user explicitly asked not to be prompted for it. */
export function isIgnoredReleaseVersion(version: string, ignored: readonly string[]): boolean {
  return ignored.includes(version);
}

export function addIgnoredReleaseVersion(
  version: string,
  ignored: readonly string[],
): readonly string[] {
  if (version.length === 0 || ignored.includes(version)) return [...ignored];
  return [...ignored, version].slice(-20);
}

export function parseIgnoredVersions(raw: string | null): readonly string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  } catch {
    return [];
  }
}

/**
 * A background (launch) check is allowed only when the last recorded check is
 * older than `throttleMs`. `now` and the stored timestamp are epoch millis.
 */
export function shouldRunMobileUpdateStartupCheck(
  lastCheckedAt: number | null,
  now: number,
  throttleMs: number = MOBILE_UPDATE_CHECK_THROTTLE_MS,
): boolean {
  if (!Number.isFinite(now)) return false;
  if (lastCheckedAt === null || !Number.isFinite(lastCheckedAt)) return true;
  return now - lastCheckedAt >= throttleMs;
}

/** Clamp a reported byte count into a renderable percentage (0–100). */
export function computeMobileUpdatePercent(downloaded: number, total: number): number {
  if (!Number.isFinite(downloaded) || !Number.isFinite(total) || total <= 0) return 0;
  const value = Math.floor((Math.max(0, downloaded) / total) * 100);
  return Math.max(0, Math.min(100, value));
}

/** A short release-notes excerpt for banners and dialogs. */
export function summarizeMobileUpdateNotes(notes: string | null, maxChars = 220): string | null {
  if (typeof notes !== 'string') return null;
  const normalized = notes
    .replace(/\r\n?/gu, '\n')
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  if (!normalized) return null;
  const firstParagraph = normalized.split('\n\n')[0] ?? normalized;
  const compact = firstParagraph
    .split('\n')
    .map((line) => line.replace(/^\s*[*\-]\s+/u, '').trim())
    .filter((line) => line.length > 0)
    .slice(0, 6)
    .join('\n');
  const text = compact || firstParagraph;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}
