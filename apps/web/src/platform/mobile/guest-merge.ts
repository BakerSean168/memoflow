/**
 * Mobile guest-to-account merge controller (#1689 / #1690 E2-b).
 *
 * Orchestrates:
 * - Post-login prompt timing (only after explicit login from guest mode, new
 *   cloud identity confirmed, session saved, guest has real data, main shell
 *   mounted; never for empty guest, failed login, non-guest login or declined).
 * - Persistence of the three decisions (`accepted` / `declined` / `deferred`),
 *   where closing/backing out/backdrop maps to `deferred` (no repeat prompt
 *   this session, entry kept in「我」).
 * - Idempotent retryable merge via read-only guest export + append-copy import
 *   with deterministic ID mapping and per-table journal checkpoints.
 * - Immediate stop on account switch (`account_switched`).
 * - Truthful distinction between `waiting_sync`, `synced` and `partial`.
 * - Guest database and `guest-profile` are NEVER deleted or mutated.
 */
import {
  createIdleMobileGuestMergeSnapshot,
  type MobileGuestMergePort,
  type MobileGuestMergeSnapshot,
} from '@memoflow/app-vue/web-core';
import {
  GUEST_IDENTITY_PREFIX,
  readGuestLoginOrigin,
  type GuestLoginOrigin,
  type GuestProfile,
} from './guest-profile';
import {
  createGuestMergeOperationId,
  createInitialGuestMergeRecord,
  getGuestMergeRecord as readRecord,
  guestMergePairKey,
  upsertGuestMergeRecord as writeRecord,
  type GuestMergeJournalRecord,
} from './guest-merge-journal';
import {
  readGuestDatabaseExport,
  withGuestReadOnlyDatabase,
  type GuestExportSnapshot,
} from './offline/guest-export';
import {
  importGuestDataToTarget,
  type GuestImportSyncState,
  type GuestImportTargetDb,
} from './offline/guest-import';

export interface MobileGuestMergeControllerOptions {
  readonly isBundled: () => boolean;
  readonly isGuestMode: () => boolean;
  readonly isAuthenticated: () => boolean;
  readonly getTargetIdentityId: () => string | null;
  readonly getTargetAccountLabel: () => string;
  readonly getTargetDatabase?: () => string | undefined;
  readonly getTargetDb: () => GuestImportTargetDb | null;
  readonly getSyncState?: () => Promise<GuestImportSyncState>;
  readonly requestSync?: (reason: string) => void;
  readonly storage?: Storage;
  readonly readGuestExport?: (guestProfile: GuestProfile) => Promise<GuestExportSnapshot>;
  readonly now?: () => Date;
  readonly uuid?: () => string;
}

export interface MobileGuestMergeController extends MobileGuestMergePort {
  /** Called once after the main authenticated mobile shell mounts. */
  checkAfterMount(): Promise<MobileGuestMergeSnapshot>;
  /** Called on logout or account switch so no stale state or in-flight write leaks. */
  handleIdentityChange(): void;
}

function originToGuestProfile(origin: GuestLoginOrigin): GuestProfile {
  return {
    identityId: origin.guestIdentityId,
    profile: origin.guestProfile,
    createdAt: origin.recordedAt,
  };
}

function isValidTargetIdentity(identityId: string | null | undefined): identityId is string {
  return (
    typeof identityId === 'string' &&
    identityId.trim().length > 0 &&
    !identityId.trim().startsWith(GUEST_IDENTITY_PREFIX)
  );
}

function shouldKeepEntryPoint(record: GuestMergeJournalRecord): boolean {
  if (record.decision === 'declined') return false;
  if (record.phase === 'synced' || record.phase === 'empty' || record.phase === 'idle') {
    return false;
  }
  return (
    record.decision === 'deferred' ||
    record.phase === 'prompt' ||
    record.phase === 'waiting_sync' ||
    record.phase === 'partial' ||
    record.phase === 'failed' ||
    record.phase === 'running' ||
    record.phase === 'unreadable' ||
    record.phase === 'account_switched'
  );
}

export function createMobileGuestMergeController(
  options: MobileGuestMergeControllerOptions,
): MobileGuestMergeController {
  // Bind once on first use, after SQLite opens. An in-flight checkpoint must never
  // be redirected to a different database during logout or a server switch.
  let database: string | undefined;
  const targetDatabase = () => (database ??= options.getTargetDatabase?.());
  const getGuestMergeRecord = (source: string, target: string, storage?: Storage) =>
    readRecord(source, target, storage, targetDatabase());
  const upsertGuestMergeRecord = (record: GuestMergeJournalRecord, storage?: Storage) =>
    writeRecord(record, storage, targetDatabase());
  const now = options.now ?? (() => new Date());
  const readGuestExport =
    options.readGuestExport ??
    ((profile: GuestProfile) =>
      withGuestReadOnlyDatabase(profile, (db) => readGuestDatabaseExport(db, profile.identityId)));

  const listeners = new Set<(snapshot: MobileGuestMergeSnapshot) => void>();
  /** Suppresses re-prompting within the same session after defer/close/backdrop. */
  const sessionDeferredPairs = new Set<string>();
  /** Ensures post-mount auto-check prompts at most once per session per account pair. */
  const sessionCheckedPairs = new Set<string>();

  let snapshot: MobileGuestMergeSnapshot = createIdleMobileGuestMergeSnapshot();
  let inFlight = false;
  let activeOrigin: GuestLoginOrigin | null = null;
  let activeTargetIdentityId: string | null = null;
  let cachedExport: GuestExportSnapshot | null = null;

  const emit = (next: MobileGuestMergeSnapshot): void => {
    snapshot = next;
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const newRecord = (pair: {
    origin: GuestLoginOrigin;
    targetIdentityId: string;
  }): GuestMergeJournalRecord =>
    createInitialGuestMergeRecord({
      sourceIdentityId: pair.origin.guestIdentityId,
      sourceProfile: pair.origin.guestProfile,
      targetIdentityId: pair.targetIdentityId,
      operationId: createGuestMergeOperationId(options.uuid),
      now,
    });

  const resolveActivePair = (): {
    origin: GuestLoginOrigin;
    targetIdentityId: string;
    pairKey: string;
  } | null => {
    if (!options.isBundled() || options.isGuestMode() || !options.isAuthenticated()) {
      return null;
    }
    const origin = readGuestLoginOrigin(options.storage);
    if (!origin) return null;
    const rawTarget = options.getTargetIdentityId();
    if (!isValidTargetIdentity(rawTarget)) return null;
    const targetIdentityId = rawTarget.trim();
    if (origin.guestIdentityId === targetIdentityId) return null;
    return {
      origin,
      targetIdentityId,
      pairKey: guestMergePairKey(origin.guestIdentityId, targetIdentityId),
    };
  };

  const stillActive = (pair: NonNullable<ReturnType<typeof resolveActivePair>>) => {
    const current = resolveActivePair();
    return (
      current?.pairKey === pair.pairKey && current.origin.guestProfile === pair.origin.guestProfile
    );
  };

  const refreshSyncStateIfNeeded = async (
    record: GuestMergeJournalRecord,
  ): Promise<{ record: GuestMergeJournalRecord; pendingUploadCount: number | null }> => {
    if (record.phase !== 'waiting_sync' || !options.getSyncState) {
      return { record, pendingUploadCount: null };
    }
    try {
      const sync = await options.getSyncState();
      if (sync.pendingUploadCount === 0 && sync.connected) {
        const updated: GuestMergeJournalRecord = {
          ...record,
          phase: 'synced',
          updatedAt: now().toISOString(),
        };
        upsertGuestMergeRecord(updated, options.storage);
        return { record: updated, pendingUploadCount: 0 };
      }
      return { record, pendingUploadCount: sync.pendingUploadCount };
    } catch {
      return { record, pendingUploadCount: null };
    }
  };

  const loadExportSafe = async (
    origin: GuestLoginOrigin,
  ): Promise<
    { ok: true; data: GuestExportSnapshot } | { ok: false; errorCode: string; errorMessage: string }
  > => {
    try {
      const data = await readGuestExport(originToGuestProfile(origin));
      return { ok: true, data };
    } catch (cause) {
      return {
        ok: false,
        errorCode: 'GUEST_DB_UNREADABLE',
        errorMessage: cause instanceof Error ? cause.message : 'Unable to read local guest data.',
      };
    }
  };

  const buildSnapshotFromRecord = (input: {
    record: GuestMergeJournalRecord;
    visible: boolean;
    summary?: GuestExportSnapshot['summary'] | null;
    pendingUploadCount?: number | null;
  }): MobileGuestMergeSnapshot => {
    const summary = input.summary ?? snapshot.summary;
    const pendingItems =
      input.record.pendingItems.length > 0
        ? input.record.pendingItems
        : (summary?.pendingItems ?? []);
    return {
      visible: input.visible,
      phase: input.record.phase,
      decision: input.record.decision,
      hasEntryPoint: shouldKeepEntryPoint(input.record),
      targetAccountLabel: options.getTargetAccountLabel(),
      sourceIdentityId: input.record.sourceIdentityId,
      targetIdentityId: input.record.targetIdentityId,
      operationId: input.record.operationId,
      summary: summary ?? null,
      progress: input.record.phase === 'running' ? snapshot.progress : null,
      copiedCount: input.record.copiedCount,
      skippedCount: input.record.skippedCount,
      pendingCount: pendingItems.reduce((sum, item) => sum + item.count, 0),
      pendingItems,
      pendingUploadCount: input.pendingUploadCount ?? null,
      errorCode: input.record.errorCode,
      errorMessage: input.record.errorMessage,
      updatedAt: input.record.updatedAt,
    };
  };

  const markAccountSwitched = (record: GuestMergeJournalRecord): MobileGuestMergeSnapshot => {
    const updated: GuestMergeJournalRecord = {
      ...record,
      phase: 'account_switched',
      errorCode: 'ACCOUNT_SWITCHED',
      errorMessage: 'Active account changed; merge stopped.',
      updatedAt: now().toISOString(),
    };
    upsertGuestMergeRecord(updated, options.storage);
    const next = buildSnapshotFromRecord({
      record: updated,
      visible: true,
      summary: cachedExport?.summary ?? snapshot.summary,
    });
    emit(next);
    return next;
  };

  const checkAfterMount = async (): Promise<MobileGuestMergeSnapshot> => {
    const pair = resolveActivePair();
    if (!pair) {
      const idle = createIdleMobileGuestMergeSnapshot();
      emit(idle);
      return idle;
    }

    activeOrigin = pair.origin;
    activeTargetIdentityId = pair.targetIdentityId;

    let existing = getGuestMergeRecord(
      pair.origin.guestIdentityId,
      pair.targetIdentityId,
      options.storage,
    );

    if (existing?.decision === 'declined') {
      const next = buildSnapshotFromRecord({ record: existing, visible: false, summary: null });
      emit(next);
      return next;
    }

    if (
      existing &&
      (existing.phase === 'waiting_sync' ||
        (existing.phase === 'synced' &&
          Date.parse(pair.origin.recordedAt) <= Date.parse(existing.updatedAt)) ||
        existing.phase === 'partial')
    ) {
      const refreshed = await refreshSyncStateIfNeeded(existing);
      existing = refreshed.record;
      const next = buildSnapshotFromRecord({
        record: existing,
        visible: false,
        pendingUploadCount: refreshed.pendingUploadCount,
      });
      emit(next);
      return next;
    }

    // If a prior session crashed while running, surface a recoverable state.
    if (existing?.phase === 'running') {
      const recovered: GuestMergeJournalRecord = {
        ...existing,
        phase: 'failed',
        errorCode: 'MERGE_INTERRUPTED',
        errorMessage: 'Previous merge did not finish. You can retry safely.',
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(recovered, options.storage);
      existing = recovered;
    }

    // Already deferred or checked in this session: keep「我」entry without popping again.
    if (sessionDeferredPairs.has(pair.pairKey) || sessionCheckedPairs.has(pair.pairKey)) {
      if (existing) {
        const next = buildSnapshotFromRecord({ record: existing, visible: false });
        emit(next);
        return next;
      }
      return snapshot;
    }

    sessionCheckedPairs.add(pair.pairKey);

    const exported = await loadExportSafe(pair.origin);

    // Abort if the account switched or user logged out while reading guest DB.
    if (!stillActive(pair)) {
      const idle = createIdleMobileGuestMergeSnapshot();
      emit(idle);
      return idle;
    }

    if (!exported.ok) {
      const record: GuestMergeJournalRecord = {
        ...(existing ?? newRecord(pair)),
        phase: 'unreadable',
        errorCode: exported.errorCode,
        errorMessage: exported.errorMessage,
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(record, options.storage);
      const next = buildSnapshotFromRecord({ record, visible: true, summary: null });
      emit(next);
      return next;
    }

    cachedExport = exported.data;

    if (!exported.data.summary.hasImportableData) {
      const emptyRecord: GuestMergeJournalRecord = {
        ...(existing ?? newRecord(pair)),
        phase: 'empty',
        pendingItems: [],
        errorCode: null,
        errorMessage: null,
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(emptyRecord, options.storage);
      const next = buildSnapshotFromRecord({
        record: emptyRecord,
        visible: false,
        summary: exported.data.summary,
      });
      emit(next);
      return next;
    }

    if (
      existing?.phase === 'synced' &&
      !exported.data.summary.pendingCount &&
      Object.entries(exported.data.tables).every(([table, rows]) =>
        rows.every((row) => !!existing?.idMap[table]?.[row.id]),
      )
    ) {
      const next = buildSnapshotFromRecord({ record: existing, visible: false });
      emit(next);
      return next;
    }

    const promptRecord: GuestMergeJournalRecord = {
      ...(existing ?? newRecord(pair)),
      phase: existing?.phase === 'failed' ? 'failed' : 'prompt',
      pendingItems: exported.data.summary.pendingItems,
      updatedAt: now().toISOString(),
    };
    upsertGuestMergeRecord(promptRecord, options.storage);
    const next = buildSnapshotFromRecord({
      record: promptRecord,
      visible: true,
      summary: exported.data.summary,
    });
    emit(next);
    return next;
  };

  const runMerge = async (): Promise<void> => {
    if (inFlight) return;
    const pair = resolveActivePair();
    if (!pair) {
      const fallbackRecord =
        activeOrigin && activeTargetIdentityId
          ? getGuestMergeRecord(
              activeOrigin.guestIdentityId,
              activeTargetIdentityId,
              options.storage,
            )
          : null;
      if (fallbackRecord) markAccountSwitched(fallbackRecord);
      return;
    }

    if (
      activeTargetIdentityId &&
      (activeTargetIdentityId !== pair.targetIdentityId ||
        activeOrigin?.guestIdentityId !== pair.origin.guestIdentityId ||
        activeOrigin?.guestProfile !== pair.origin.guestProfile)
    ) {
      const prior = getGuestMergeRecord(
        activeOrigin?.guestIdentityId ?? pair.origin.guestIdentityId,
        activeTargetIdentityId,
        options.storage,
      );
      if (prior) markAccountSwitched(prior);
      return;
    }

    activeOrigin = pair.origin;
    activeTargetIdentityId = pair.targetIdentityId;

    const record =
      getGuestMergeRecord(pair.origin.guestIdentityId, pair.targetIdentityId, options.storage) ??
      newRecord(pair);

    inFlight = true;
    try {
      const runningRecord: GuestMergeJournalRecord = {
        ...record,
        decision: 'accepted',
        phase: 'running',
        errorCode: null,
        errorMessage: null,
        startedAt: record.startedAt ?? now().toISOString(),
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(runningRecord, options.storage);
      emit(
        buildSnapshotFromRecord({
          record: runningRecord,
          visible: true,
          summary: cachedExport?.summary ?? snapshot.summary,
        }),
      );

      // Re-read guest DB read-only so any retry sees exact current source rows.
      const exported = await loadExportSafe(pair.origin);
      if (!stillActive(pair)) {
        markAccountSwitched(runningRecord);
        return;
      }
      if (!exported.ok) {
        const unreadableRecord: GuestMergeJournalRecord = {
          ...runningRecord,
          phase: 'unreadable',
          errorCode: exported.errorCode,
          errorMessage: exported.errorMessage,
          updatedAt: now().toISOString(),
        };
        upsertGuestMergeRecord(unreadableRecord, options.storage);
        emit(buildSnapshotFromRecord({ record: unreadableRecord, visible: true }));
        return;
      }
      cachedExport = exported.data;

      if (!exported.data.summary.hasImportableData) {
        const emptyRecord: GuestMergeJournalRecord = {
          ...runningRecord,
          phase: 'empty',
          pendingItems: [],
          updatedAt: now().toISOString(),
        };
        upsertGuestMergeRecord(emptyRecord, options.storage);
        emit(
          buildSnapshotFromRecord({
            record: emptyRecord,
            visible: true,
            summary: exported.data.summary,
          }),
        );
        return;
      }

      const targetDb = options.getTargetDb();
      if (!targetDb) {
        const failedRecord: GuestMergeJournalRecord = {
          ...runningRecord,
          phase: 'failed',
          errorCode: 'TARGET_DB_UNAVAILABLE',
          errorMessage: 'Local account database is not ready yet. Please retry.',
          updatedAt: now().toISOString(),
        };
        upsertGuestMergeRecord(failedRecord, options.storage);
        emit(
          buildSnapshotFromRecord({
            record: failedRecord,
            visible: true,
            summary: exported.data.summary,
          }),
        );
        return;
      }

      const result = await importGuestDataToTarget({
        exportSnapshot: exported.data,
        targetDb,
        journal: runningRecord,
        getCurrentIdentityId: () => (stillActive(pair) ? pair.targetIdentityId : ''),
        getSyncState: options.getSyncState,
        requestSync: options.requestSync,
        now,
        onProgress: (progress) => {
          emit({
            ...snapshot,
            visible: true,
            phase: 'running',
            progress,
          });
        },
        onCheckpoint: (checkpoint) => {
          upsertGuestMergeRecord(checkpoint, options.storage);
        },
      });

      emit(
        buildSnapshotFromRecord({
          record: result.journal,
          visible: true,
          summary: exported.data.summary,
          pendingUploadCount: result.pendingUploadCount,
        }),
      );
    } finally {
      inFlight = false;
    }
  };

  const decline = (): void => {
    if (inFlight) return;
    const pair = resolveActivePair();
    if (!pair) {
      emit({ ...snapshot, visible: false });
      return;
    }
    const existing =
      getGuestMergeRecord(pair.origin.guestIdentityId, pair.targetIdentityId, options.storage) ??
      newRecord(pair);
    const declined: GuestMergeJournalRecord = {
      ...existing,
      decision: 'declined',
      phase: 'idle',
      errorCode: null,
      errorMessage: null,
      updatedAt: now().toISOString(),
    };
    upsertGuestMergeRecord(declined, options.storage);
    sessionDeferredPairs.add(pair.pairKey);
    emit(buildSnapshotFromRecord({ record: declined, visible: false }));
  };

  const defer = (): void => {
    if (inFlight) return;
    const pair = resolveActivePair();
    if (!pair) {
      emit({ ...snapshot, visible: false });
      return;
    }
    sessionDeferredPairs.add(pair.pairKey);
    const existing =
      getGuestMergeRecord(pair.origin.guestIdentityId, pair.targetIdentityId, options.storage) ??
      newRecord(pair);
    const nextPhase =
      existing.phase === 'idle' || existing.phase === 'empty' ? 'prompt' : existing.phase;
    const deferred: GuestMergeJournalRecord = {
      ...existing,
      decision: 'deferred',
      phase: nextPhase,
      updatedAt: now().toISOString(),
    };
    upsertGuestMergeRecord(deferred, options.storage);
    emit(buildSnapshotFromRecord({ record: deferred, visible: false }));
  };

  const dismiss = (): void => {
    if (inFlight) return;
    if (snapshot.phase === 'prompt' || snapshot.phase === 'unreadable') {
      defer();
      return;
    }
    emit({ ...snapshot, visible: false });
  };

  const open = async (): Promise<void> => {
    const pair = resolveActivePair();
    if (!pair) return;
    activeOrigin = pair.origin;
    activeTargetIdentityId = pair.targetIdentityId;

    let record =
      getGuestMergeRecord(pair.origin.guestIdentityId, pair.targetIdentityId, options.storage) ??
      newRecord(pair);

    if (record.phase === 'waiting_sync') {
      const refreshed = await refreshSyncStateIfNeeded(record);
      record = refreshed.record;
      emit(
        buildSnapshotFromRecord({
          record,
          visible: true,
          pendingUploadCount: refreshed.pendingUploadCount,
        }),
      );
      return;
    }

    if (record.phase === 'partial' || record.phase === 'synced') {
      emit(buildSnapshotFromRecord({ record, visible: true }));
      return;
    }

    const exported = await loadExportSafe(pair.origin);
    if (!stillActive(pair)) return;
    if (!exported.ok) {
      const unreadable: GuestMergeJournalRecord = {
        ...record,
        phase: 'unreadable',
        errorCode: exported.errorCode,
        errorMessage: exported.errorMessage,
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(unreadable, options.storage);
      emit(buildSnapshotFromRecord({ record: unreadable, visible: true, summary: null }));
      return;
    }

    cachedExport = exported.data;
    if (!exported.data.summary.hasImportableData) {
      const empty: GuestMergeJournalRecord = {
        ...record,
        phase: 'empty',
        pendingItems: [],
        updatedAt: now().toISOString(),
      };
      upsertGuestMergeRecord(empty, options.storage);
      emit(
        buildSnapshotFromRecord({ record: empty, visible: true, summary: exported.data.summary }),
      );
      return;
    }

    const nextRecord: GuestMergeJournalRecord = {
      ...record,
      phase: record.phase === 'failed' ? 'failed' : 'prompt',
      pendingItems: exported.data.summary.pendingItems,
      updatedAt: now().toISOString(),
    };
    emit(
      buildSnapshotFromRecord({
        record: nextRecord,
        visible: true,
        summary: exported.data.summary,
      }),
    );
  };

  const handleIdentityChange = (): void => {
    activeOrigin = null;
    activeTargetIdentityId = null;
    cachedExport = null;
    emit(createIdleMobileGuestMergeSnapshot());
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    checkAfterMount,
    open,
    merge: runMerge,
    retry: runMerge,
    decline,
    defer,
    dismiss,
    handleIdentityChange,
  };
}
