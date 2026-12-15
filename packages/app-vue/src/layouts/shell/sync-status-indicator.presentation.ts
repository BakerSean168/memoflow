import type {
  DesktopSyncErrorCategoryDTO,
  DesktopSyncPhaseDTO,
  DesktopSyncSnapshotDTO,
  ProfileCloudState,
} from '@memoflow/desktop-contracts';

export type SyncIndicatorState = 'synced' | 'pending' | 'offline' | 'error';

export interface SyncProfileItem {
  readonly id: 'nickname' | 'bio' | 'avatar';
  readonly labelKey: string;
  /** Current value; null for the avatar row. */
  readonly value: string | null;
  /** Shown when the value itself is intentionally not displayed. */
  readonly detailKey?: string;
}

export interface SyncBusinessPresentation {
  readonly phase: DesktopSyncPhaseDTO;
  readonly phaseKey: string;
  readonly lastSyncedAt: number | null;
  readonly errorCategory: DesktopSyncErrorCategoryDTO | null;
  readonly pending: boolean;
  /** Syncable rows still queued for upload; 0 when the queue is empty. */
  readonly uploadPendingCount: number;
  readonly lastUploadedAt: number | null;
  readonly lastFailureAt: number | null;
  readonly failureCategory: DesktopSyncErrorCategoryDTO | null;
  readonly failureCode: string | null;
}

export interface SyncStatusIndicatorPresentation {
  readonly state: SyncIndicatorState;
  readonly badgeCount: number | null;
  /** Red badge even when the count is zero (rejected sync). */
  readonly showAlertBadge: boolean;
  readonly profileItems: readonly SyncProfileItem[];
  readonly business: SyncBusinessPresentation;
  readonly lastSyncedAt: number | null;
  readonly errorCategory: DesktopSyncErrorCategoryDTO | null;
  readonly showOfflineNote: boolean;
}

export interface SyncIndicatorInput {
  readonly cloudAccountBound: boolean;
  readonly cloudState?: ProfileCloudState;
  readonly snapshot: DesktopSyncSnapshotDTO | null;
  readonly avatarPending: boolean;
}

const PHASE_KEYS: Readonly<Record<DesktopSyncPhaseDTO, string>> = {
  idle: 'shell.sync.phase.idle',
  connecting: 'shell.sync.phase.connecting',
  download_error: 'shell.sync.phase.downloadError',
  connected: 'shell.sync.phase.connected',
  synced: 'shell.sync.phase.synced',
  pending: 'shell.sync.phase.pending',
  upload_error: 'shell.sync.phase.uploadError',
};

function latest(...values: Array<number | null>): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    result = result === null ? value : Math.max(result, value);
  }
  return result;
}

/**
 * Project the sanitized main-process snapshot into the tiny shell indicator
 * surface. The upload queue contributes its real depth when known; a dataset
 * that has not completed a sync still contributes one pending row.
 */
export function presentSyncStatusIndicator(
  input: SyncIndicatorInput,
): SyncStatusIndicatorPresentation | null {
  if (!input.cloudAccountBound || !input.snapshot) return null;

  const { snapshot } = input;
  const profileItems: SyncProfileItem[] = snapshot.profile.pendingFields.map((field) =>
    field.field === 'nickname'
      ? {
          id: 'nickname',
          labelKey: 'shell.sync.profile.nickname',
          value: field.value,
        }
      : {
          id: 'bio',
          labelKey: 'shell.sync.profile.bio',
          value: field.value || null,
          detailKey: field.value ? undefined : 'shell.sync.profile.bioChanged',
        },
  );
  if (input.avatarPending) {
    profileItems.push({
      id: 'avatar',
      labelKey: 'shell.sync.profile.avatar',
      value: null,
      detailKey: 'shell.sync.profile.avatarPending',
    });
  }

  const businessPending = snapshot.business.pending;
  // Exact upload debt when known; the boolean still contributes one item for a
  // dataset that has not completed its first sync (no row counts yet).
  const uploadPendingCount = snapshot.business.upload.pendingCount;
  const businessItems = uploadPendingCount > 0 ? uploadPendingCount : businessPending ? 1 : 0;
  const totalPending = profileItems.length + businessItems;
  const errorCategory = snapshot.profile.failureCategory ?? snapshot.business.errorCategory;
  // The cloud connection badge is the primary reachability signal; a network
  // failure reported by either delivery path keeps the indicator honest when
  // that snapshot has not refreshed yet.
  const accountClosed = input.cloudState === 'ACCOUNT_CLOSED';
  const offline = !accountClosed && (input.cloudState === 'OFFLINE' || errorCategory === 'network');
  const errored = accountClosed || input.cloudState === 'REAUTH_REQUIRED' || errorCategory !== null;

  const state: SyncIndicatorState = offline
    ? 'offline'
    : errored
      ? 'error'
      : totalPending > 0
        ? 'pending'
        : 'synced';

  return {
    state,
    badgeCount: state === 'pending' || state === 'error' ? totalPending || null : null,
    showAlertBadge: state === 'error',
    profileItems,
    business: {
      phase: snapshot.business.phase,
      phaseKey: PHASE_KEYS[snapshot.business.phase],
      lastSyncedAt: snapshot.business.lastSyncedAt,
      errorCategory: snapshot.business.errorCategory,
      pending: businessPending,
      uploadPendingCount,
      lastUploadedAt: snapshot.business.upload.lastUploadedAt,
      lastFailureAt: snapshot.business.upload.lastFailureAt,
      failureCategory: snapshot.business.upload.failureCategory,
      failureCode: snapshot.business.upload.failureCode,
    },
    lastSyncedAt: latest(snapshot.profile.lastSyncedAt, snapshot.business.lastSyncedAt),
    errorCategory,
    showOfflineNote: offline,
  };
}
