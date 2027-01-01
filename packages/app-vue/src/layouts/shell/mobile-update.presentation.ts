/**
 * Mobile update presentation helpers (Issue #2004).
 *
 * Pure projections from the canonical `MobileUpdateSnapshotView` to the
 * labels, icons and progress values the mobile shell renders. Keeps the
 * banner / indicator / settings section free of state-shape branching.
 */
import type {
  MobileUpdateFailureCode,
  MobileUpdateFailureView,
  MobileUpdateProgressView,
  MobileUpdateReleaseView,
  MobileUpdateSnapshotView,
} from '../../di/mobile-update';
import { computeMobileUpdatePercent, summarizeMobileUpdateNotes } from './mobile-update-state';

export type MobileUpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'permission-required'
  | 'installing'
  | 'install-ready'
  | 'failed';

export type MobileUpdateAction = 'none' | 'check' | 'download' | 'cancel' | 'install' | 'retry';

export interface MobileUpdateStatusPresentation {
  readonly kind: MobileUpdateStatusKind;
  readonly titleKey: string;
  readonly descriptionKey: string;
  /** i18n key under `setting.updates.troubleshooting.failureCodeValue`. */
  readonly failureCodeKey: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly action: MobileUpdateAction;
  readonly actionKey: string | null;
  readonly progressPercent: number | null;
  readonly progress: MobileUpdateProgressView | null;
  readonly release: MobileUpdateReleaseView | null;
}

const KIND_BY_TYPE: Readonly<Record<MobileUpdateSnapshotView['type'], MobileUpdateStatusKind>> = {
  idle: 'idle',
  checking: 'checking',
  'up-to-date': 'up-to-date',
  available: 'available',
  downloading: 'downloading',
  downloaded: 'downloaded',
  'permission-required': 'permission-required',
  installing: 'installing',
  'install-ready': 'install-ready',
  failed: 'failed',
};

const TITLE_KEYS: Readonly<Record<MobileUpdateStatusKind, string>> = {
  idle: 'setting.updates.status.readyToCheck',
  checking: 'setting.updates.status.checking',
  'up-to-date': 'setting.updates.status.upToDate',
  available: 'setting.updates.status.available',
  downloading: 'setting.updates.status.downloading',
  downloaded: 'setting.updates.status.preparing',
  'permission-required': 'setting.updates.mobile.permissionRequiredTitle',
  installing: 'setting.updates.mobile.installingTitle',
  'install-ready': 'setting.updates.status.updateReady',
  failed: 'setting.updates.status.failed',
};

const IDLE_DESCRIPTION_KEY = 'setting.updates.mobile.readyToCheckDescription';

const DESCRIPTION_KEYS: Readonly<Record<Exclude<MobileUpdateStatusKind, 'failed'>, string>> = {
  idle: IDLE_DESCRIPTION_KEY,
  checking: 'setting.updates.description.checking',
  'up-to-date': 'setting.updates.mobile.upToDateDescription',
  available: 'setting.updates.mobile.availableDescription',
  downloading: 'setting.updates.description.downloading',
  downloaded: 'setting.updates.description.preparing',
  'permission-required': 'setting.updates.mobile.permissionRequiredDescription',
  installing: 'setting.updates.mobile.installingDescription',
  'install-ready': 'setting.updates.mobile.installReadyDescription',
};

const FAILURE_DESCRIPTION_KEYS: Readonly<Record<MobileUpdateFailureCode, string>> = {
  'network-unavailable': 'setting.updates.mobile.failureDescription.networkUnavailable',
  'feed-unavailable': 'setting.updates.mobile.failureDescription.feedUnavailable',
  'download-failed': 'setting.updates.mobile.failureDescription.downloadFailed',
  'checksum-mismatch': 'setting.updates.mobile.failureDescription.checksumMismatch',
  'insufficient-storage': 'setting.updates.mobile.failureDescription.insufficientStorage',
  'permission-denied': 'setting.updates.mobile.failureDescription.permissionDenied',
  'install-unavailable': 'setting.updates.mobile.failureDescription.installUnavailable',
  'permission-not-granted': 'setting.updates.mobile.failureDescription.permissionNotGranted',
  'verification-failed': 'setting.updates.mobile.failureDescription.verificationFailed',
  unknown: 'setting.updates.mobile.failureDescription.unknown',
};

/** The release carried by states that have one; `null` for idle/checking/up-to-date. */
export function mobileUpdateReleaseOf(
  snapshot: MobileUpdateSnapshotView | null,
): MobileUpdateReleaseView | null {
  if (!snapshot) return null;
  if ('release' in snapshot) {
    return (snapshot as { readonly release?: MobileUpdateReleaseView | null }).release ?? null;
  }
  return null;
}

export function mobileUpdateFailureDescriptionKey(code: MobileUpdateFailureCode): string {
  return FAILURE_DESCRIPTION_KEYS[code] ?? FAILURE_DESCRIPTION_KEYS.unknown;
}

export function presentMobileUpdateStatus(
  snapshot: MobileUpdateSnapshotView | null,
): MobileUpdateStatusPresentation {
  if (!snapshot) {
    return {
      kind: 'idle',
      titleKey: TITLE_KEYS.idle,
      descriptionKey: IDLE_DESCRIPTION_KEY,
      failureCodeKey: null,
      failureCode: null,
      failureMessage: null,
      action: 'none',
      actionKey: null,
      progressPercent: null,
      progress: null,
      release: null,
    };
  }

  const kind = KIND_BY_TYPE[snapshot.type];
  const release = mobileUpdateReleaseOf(snapshot);
  const base = {
    kind,
    titleKey: TITLE_KEYS[kind],
    progressPercent: null as number | null,
    progress: null as MobileUpdateProgressView | null,
    release,
  };

  switch (snapshot.type) {
    case 'idle':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.idle,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'check',
        actionKey: 'setting.updates.check',
      };
    case 'checking':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.checking,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'check',
        actionKey: 'setting.updates.check',
      };
    case 'up-to-date':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS['up-to-date'],
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'check',
        actionKey: 'setting.updates.check',
      };
    case 'available':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.available,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'download',
        actionKey: 'setting.updates.mobile.download',
      };
    case 'downloading': {
      const progress = snapshot.progress;
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.downloading,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'cancel',
        actionKey: 'setting.updates.mobile.cancelDownload',
        progressPercent: computeMobileUpdatePercent(progress.bytesDownloaded, progress.totalBytes),
        progress,
      };
    }
    case 'downloaded':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.downloaded,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'none',
        actionKey: null,
      };
    case 'permission-required':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS['permission-required'],
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'install',
        actionKey: 'setting.updates.mobile.openInstallSettings',
      };
    case 'installing':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.installing,
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'none',
        actionKey: null,
      };
    case 'install-ready':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS['install-ready'],
        failureCodeKey: null,
        failureCode: null,
        failureMessage: null,
        action: 'install',
        actionKey: 'setting.updates.mobile.installNow',
      };
    case 'failed': {
      const failure: MobileUpdateFailureView = snapshot.failure;
      const action: MobileUpdateAction = !snapshot.retryable
        ? 'check'
        : snapshot.operation === 'check'
          ? 'check'
          : snapshot.operation === 'install'
            ? 'install'
            : 'download';
      const actionKey =
        action === 'download'
          ? 'setting.updates.retryDownload'
          : action === 'install'
            ? 'setting.updates.retryInstall'
            : 'setting.updates.retryCheck';
      return {
        ...base,
        descriptionKey: mobileUpdateFailureDescriptionKey(failure.code),
        failureCodeKey: `setting.updates.troubleshooting.failureCodeValue.${failure.code}`,
        failureCode: failure.code,
        failureMessage: failure.message,
        action,
        actionKey,
      };
    }
  }
}

/** Launch prompt visibility rule: only an available, non-ignored release prompts. */
export function shouldShowMobileUpdateLaunchPrompt(
  snapshot: MobileUpdateSnapshotView | null,
  dismissed: boolean,
): boolean {
  if (!snapshot || dismissed) return false;
  return snapshot.type === 'available' && snapshot.ignored === false;
}

export interface MobileUpdateBannerPresentation {
  readonly kind: 'available' | 'downloading' | 'install-ready' | 'failed';
  readonly release: MobileUpdateReleaseView | null;
  readonly titleKey: string;
  readonly description: string | null;
  readonly progressPercent: number | null;
  readonly failureCode: MobileUpdateFailureCode | null;
}

/**
 * Non-blocking banner presentation for the mobile shell. Returns `null` for
 * states that must not interrupt the user (idle / checking / up-to-date /
 * downloaded / permission-required / installing), for a dismissed prompt and
 * for a check failure (the launch check never nags).
 */
export function presentMobileUpdateBanner(
  snapshot: MobileUpdateSnapshotView | null,
  options: {
    readonly dismissed: boolean;
    readonly summary: (snapshot: MobileUpdateSnapshotView) => string;
  },
): MobileUpdateBannerPresentation | null {
  if (!snapshot) return null;
  const release = mobileUpdateReleaseOf(snapshot);
  if (snapshot.type === 'available') {
    if (snapshot.ignored || options.dismissed) return null;
    return {
      kind: 'available',
      release,
      titleKey: 'shell.mobile.update.title',
      description:
        summarizeMobileUpdateNotes(snapshot.release.releaseNotes) ?? options.summary(snapshot),
      progressPercent: null,
      failureCode: null,
    };
  }
  if (snapshot.type === 'downloading') {
    return {
      kind: 'downloading',
      release,
      titleKey: 'shell.mobile.update.downloading',
      description: null,
      progressPercent: computeMobileUpdatePercent(
        snapshot.progress.bytesDownloaded,
        snapshot.progress.totalBytes,
      ),
      failureCode: null,
    };
  }
  if (snapshot.type === 'install-ready') {
    return {
      kind: 'install-ready',
      release,
      titleKey: 'shell.mobile.update.installReady',
      description: null,
      progressPercent: null,
      failureCode: null,
    };
  }
  if (snapshot.type === 'failed' && snapshot.operation !== 'check') {
    return {
      kind: 'failed',
      release: snapshot.release,
      titleKey:
        snapshot.operation === 'install'
          ? 'shell.mobile.update.installFailedTitle'
          : 'shell.mobile.update.downloadFailedTitle',
      description: null,
      progressPercent: null,
      failureCode: snapshot.failure.code,
    };
  }
  return null;
}
