import type { MobileUpdateSnapshotView } from '../../di/mobile-update';
import {
  computeMobileUpdatePercent,
  summarizeMobileUpdateNotes,
} from '../../layouts/shell/mobile-update-state';
import {
  mobileUpdateFailureDescriptionKey,
  mobileUpdateReleaseOf,
} from '../../layouts/shell/mobile-update.presentation';

export type MobileUpdateSettingsKind =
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

export type MobileUpdateSettingsAction =
  | 'none'
  | 'check'
  | 'download'
  | 'cancel'
  | 'install'
  | 'retry'
  | 'openPermissionSettings';

export interface MobileUpdateSettingsPresentation {
  readonly kind: MobileUpdateSettingsKind;
  readonly titleKey: string;
  readonly descriptionKey: string;
  /** i18n key under `setting.updates.troubleshooting.failureCodeValue` (failed only). */
  readonly failureCodeKey: string | null;
  readonly failureCode: string | null;
  readonly action: MobileUpdateSettingsAction;
  readonly actionKey: string | null;
  readonly progressPercent: number | null;
  readonly bytesDownloaded: number;
  readonly totalBytes: number;
  readonly release: {
    readonly version: string;
    readonly channel: string;
    readonly publishedAt: string | null;
    readonly releaseNotes: string | null;
    readonly releaseNotesSummary: string | null;
    readonly assetName: string;
    readonly assetSize: number;
  } | null;
}

const TITLE_KEYS: Record<MobileUpdateSettingsKind, string> = {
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

const KIND_BY_TYPE: Record<MobileUpdateSnapshotView['type'], MobileUpdateSettingsKind> = {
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

const DESCRIPTION_KEYS: Record<Exclude<MobileUpdateSettingsKind, 'failed'>, string> = {
  idle: 'setting.updates.mobile.readyToCheckDescription',
  checking: 'setting.updates.description.checking',
  'up-to-date': 'setting.updates.mobile.upToDateDescription',
  available: 'setting.updates.mobile.availableDescription',
  downloading: 'setting.updates.description.downloading',
  downloaded: 'setting.updates.description.preparing',
  'permission-required': 'setting.updates.mobile.permissionRequiredDescription',
  installing: 'setting.updates.mobile.installingDescription',
  'install-ready': 'setting.updates.mobile.installReadyDescription',
};

function releaseView(snapshot: MobileUpdateSnapshotView | null) {
  const release = mobileUpdateReleaseOf(snapshot);
  if (!release) return null;
  return {
    version: release.version,
    channel: release.channel,
    publishedAt: release.publishedAt,
    releaseNotes: release.releaseNotes,
    releaseNotesSummary: summarizeMobileUpdateNotes(release.releaseNotes),
    assetName: release.asset.name,
    assetSize: release.asset.size,
  };
}

export function presentMobileUpdateSettings(
  snapshot: MobileUpdateSnapshotView | null,
): MobileUpdateSettingsPresentation {
  if (!snapshot) {
    return {
      kind: 'idle',
      titleKey: TITLE_KEYS.idle,
      descriptionKey: DESCRIPTION_KEYS.idle,
      failureCodeKey: null,
      failureCode: null,
      action: 'check',
      actionKey: 'setting.updates.check',
      progressPercent: null,
      bytesDownloaded: 0,
      totalBytes: 0,
      release: null,
    };
  }

  const kind = KIND_BY_TYPE[snapshot.type];
  const base = {
    kind,
    titleKey: TITLE_KEYS[kind],
    failureCodeKey: null as string | null,
    failureCode: null as string | null,
    progressPercent: null as number | null,
    bytesDownloaded: 0,
    totalBytes: 0,
    release: releaseView(snapshot),
  };

  switch (snapshot.type) {
    case 'idle':
    case 'checking':
    case 'up-to-date':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS[kind as Exclude<MobileUpdateSettingsKind, 'failed'>],
        action: 'check',
        actionKey: 'setting.updates.check',
      };
    case 'available':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.available,
        action: 'download',
        actionKey: 'setting.updates.mobile.download',
      };
    case 'downloading':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.downloading,
        action: 'cancel',
        actionKey: 'setting.updates.mobile.cancelDownload',
        progressPercent: computeMobileUpdatePercent(
          snapshot.progress.bytesDownloaded,
          snapshot.progress.totalBytes,
        ),
        bytesDownloaded: snapshot.progress.bytesDownloaded,
        totalBytes: snapshot.progress.totalBytes,
      };
    case 'downloaded':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.downloaded,
        action: 'none',
        actionKey: null,
      };
    case 'permission-required':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS['permission-required'],
        action: 'openPermissionSettings',
        actionKey: 'setting.updates.mobile.openInstallSettings',
      };
    case 'installing':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS.installing,
        action: 'none',
        actionKey: null,
      };
    case 'install-ready':
      return {
        ...base,
        descriptionKey: DESCRIPTION_KEYS['install-ready'],
        action: 'install',
        actionKey: 'setting.updates.mobile.installNow',
      };
    case 'failed': {
      const operation = snapshot.operation;
      const retryable = snapshot.retryable;
      const action: MobileUpdateSettingsAction = !retryable
        ? 'check'
        : operation === 'check'
          ? 'check'
          : operation === 'install'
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
        descriptionKey: mobileUpdateFailureDescriptionKey(snapshot.failure.code),
        failureCodeKey: `setting.updates.troubleshooting.failureCodeValue.${snapshot.failure.code}`,
        failureCode: snapshot.failure.code,
        action,
        actionKey,
      };
    }
  }
}
