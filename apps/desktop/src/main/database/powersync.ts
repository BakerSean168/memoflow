/**
 * @file PowerSync Integration for Electron Main Process
 * @description
 *
 * Initialises a PowerSync database (backed by its own SQLite file) that keeps
 * the local dataset in sync with the Postgres backend via the self-hosted
 * PowerSync Service.
 *
 * Design decisions:
 *   - PowerSync's Node SDK (`@powersync/node`) internally manages its own
 *     SQLite connection, but it now points at the unified desktop business
 *     database file so sync and local business reads observe the same data.
 *   - The connector obtains a PowerSync-specific RS256 JWT from the API's
 *     `/powersync/token` endpoint, authenticating via the existing HS256 access token.
 *   - CRUD uploads are batched to `/powersync/crud` in the API: several local
 *     transactions per request, whole transactions only, one Prisma transaction
 *     per request server-side.
 *   - Profile runtime opens local-only first via `openPowerSyncLocalOnly()`, then
 *     promotes to sync with `ensurePowerSyncSyncMode()` after authentication.
 *     Use `shutdownPowerSync()` on profile teardown / app quit (data preserved).
 */

import { PowerSyncDatabase } from '@powersync/node';
import type {
  AbstractPowerSyncDatabase,
  PowerSyncBackendConnector,
  PowerSyncCredentials,
} from '@powersync/common';
import { BrowserWindow, app } from 'electron';
import path from 'path';
import fs from 'fs';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import {
  ProfileImportSyncReceiptSchema,
  type ProfileImportSyncReadbackKey,
  type ProfileImportSyncRequest,
} from '@memoflow/data-portability-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { profileImportSyncReadbackKey } from './profile-import-staging';
import { createLogger } from '@memoflow/utils/logger';
import { startupDiagnostics } from '../utils/startup-diagnostics';
import { getApiBaseUrl } from '../utils/api-config';
import {
  UPLOAD_BATCH_MAX_OPS,
  collectCrudUploadBatch,
  countPendingSyncChanges,
  NON_SYNCABLE_LOCAL_CRUD_TABLES,
} from './powersync-crud';
import { recoverLabelCanonicalId } from './powersync-label-recovery';
import { recoverPreferenceCanonicalId } from './powersync-preference-recovery';
import { resolvePreferenceRevisionConflict } from './powersync-preference-revision-conflict';
import { resolveRowVersionConflict } from './powersync-row-version-conflict';
import { persistRejectedTransaction } from './powersync-transaction-rejection';
import { normalizePowerSyncTableName, POWER_SYNC_CHANGE_TABLES } from './powersync-table-changes';
import { resolvePackagedWorkerPath } from './packaged-worker-path';
import {
  describePowerSyncStatus,
  describeUploadFailure,
  type PowerSyncStatusLike,
  type SafeSyncHealth,
  type SafeSyncUploadHealth,
} from './powersync-health';
import { closePowerSyncHttpTransport, powerSyncHttpFetch } from './powersync-http-transport';

import {
  createProfileImportCheckpointTracker,
  type ProfileImportCheckpointObservation,
  type ProfileImportCheckpointScope,
} from './profile-import-checkpoint';

const syncLogger = createLogger('DesktopPowerSync');

export interface CloudCredentialProvider {
  getAccessToken(): Promise<string | null>;
  onUnauthorized?(): void;
}

// ──────────────────────────────────────────────
// Module state
// ──────────────────────────────────────────────

interface ProfileDatabaseInstance {
  db: PowerSyncDatabase;
  path: string;
  phase: 'opening' | 'open' | 'closing' | 'close-failed';
  ready: Promise<void>;
  syncConnected: boolean;
  importConnector?: DesktopPowerSyncConnector;
  importCheckpoint?: ReturnType<typeof createProfileImportCheckpointTracker>;
  disposeImportCheckpoint?: () => void;
  notificationSyncScope?: 'desktop-local';
  syncTail: Promise<void>;
  syncGeneration: number;
  syncController: AbortController | null;
  disconnecting: Promise<void> | null;
  closing: Promise<void> | null;
}

let powerSyncInstance: ProfileDatabaseInstance | null = null;

/**
 * Upload-side observations the SDK status does not carry: when the last CRUD
 * batch finished and the categorical reason for the last failure. Reset with
 * the Profile database so one account never inherits another's timestamps.
 */
interface UploadTelemetry {
  lastUploadedAt?: number;
  lastFailureAt?: number;
  failure?: Omit<SafeSyncUploadHealth, 'pendingCount'>;
}

let uploadTelemetry: UploadTelemetry = {};

function resetUploadTelemetry(): void {
  uploadTelemetry = {};
}

function recordUploadSuccess(): void {
  uploadTelemetry.lastUploadedAt = Date.now();
}

function recordUploadFailure(error: unknown): void {
  uploadTelemetry.lastFailureAt = Date.now();
  uploadTelemetry.failure = describeUploadFailure(error);
}

function uploadHealthProjection(pendingCount: number): SafeSyncUploadHealth {
  return {
    pendingCount,
    ...(uploadTelemetry.lastUploadedAt !== undefined
      ? { lastUploadedAt: uploadTelemetry.lastUploadedAt }
      : {}),
    ...(uploadTelemetry.lastFailureAt !== undefined
      ? { lastFailureAt: uploadTelemetry.lastFailureAt }
      : {}),
    ...uploadTelemetry.failure,
  };
}

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function ensureDbDirectory(dbPath: string): string {
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  return dbPath;
}

function createPowerSyncDatabase(dbPath: string): PowerSyncDatabase {
  return new PowerSyncDatabase({
    schema: PowerSyncAppSchema,
    // Avoid mixing Electron's native fetch with the SDK's separate undici agent.
    remoteOptions: { customFetch: powerSyncHttpFetch },
    database: {
      dbFilename: dbPath,
      openWorker: (filename, options) => {
        const resolvedFilename = resolvePackagedWorkerPath(filename, {
          isPackaged: app.isPackaged,
        });

        return new Worker(resolvedFilename, options);
      },
    },
  });
}

async function purgeNonSyncableLocalCrud(
  db: Pick<PowerSyncDatabase, 'writeTransaction'>,
): Promise<void> {
  const placeholders = NON_SYNCABLE_LOCAL_CRUD_TABLES.map(() => '?').join(', ');

  await db.writeTransaction(async (tx) => {
    const queuedCrud = await tx.get<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM ps_crud
       WHERE json_extract(data, '$.type') IN (${placeholders})`,
      [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
    );

    const queuedRows = await tx.get<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM ps_updated_rows
       WHERE row_type IN (${placeholders})`,
      [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
    );

    if (queuedCrud.count === 0 && queuedRows.count === 0) {
      return;
    }

    console.log('[PowerSync] Purging non-syncable local CRUD rows', {
      queuedCrud: queuedCrud.count,
      queuedRows: queuedRows.count,
      tables: NON_SYNCABLE_LOCAL_CRUD_TABLES,
    });

    await tx.execute(
      `DELETE FROM ps_crud
       WHERE json_extract(data, '$.type') IN (${placeholders})`,
      [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
    );

    await tx.execute(
      `DELETE FROM ps_updated_rows
       WHERE row_type IN (${placeholders})`,
      [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
    );
  });
}

// ──────────────────────────────────────────────
// Backend Connector
// ──────────────────────────────────────────────

export class DesktopPowerSyncConnector implements PowerSyncBackendConnector {
  private readonly apiBaseUrl: string;
  private readonly credentialProvider: CloudCredentialProvider;

  constructor(
    credentialProvider: CloudCredentialProvider,
    private readonly signal: AbortSignal,
  ) {
    this.apiBaseUrl = getApiBaseUrl();
    this.credentialProvider = credentialProvider;
  }

  /**
   * Fetches a short-lived RS256 JWT from the API, authenticating via the
   * existing HS256 access token stored in safeStorage.
   */
  async fetchCredentials(): Promise<PowerSyncCredentials> {
    this.signal.throwIfAborted();
    const accessToken = await this.credentialProvider.getAccessToken();
    this.signal.throwIfAborted();

    if (!accessToken) {
      throw new Error(
        '[PowerSync] No cloud-eligible access token — guest/offline profiles stay local',
      );
    }

    const response = await fetch(`${this.apiBaseUrl}/powersync/token`, {
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(5_000)]),
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      if (response.status === 401) this.credentialProvider.onUnauthorized?.();
      // Do not include response bodies: upstream errors can contain credentials.
      throw new Error(`[PowerSync] Credential request rejected (HTTP ${response.status})`);
    }

    const payload = (await response.json()) as {
      ok: boolean;
      data?: {
        token?: string;
        endpoint?: string;
        expiresIn?: number;
      };
      message?: string;
    };

    if (
      !payload?.ok ||
      !payload.data?.token ||
      !payload.data?.endpoint ||
      !payload.data?.expiresIn
    ) {
      throw new Error('[PowerSync] Invalid credentials response contract from API');
    }

    const expiresAt = new Date(Date.now() + payload.data.expiresIn * 1000);
    syncLogger.info('Sync credentials received', {
      expiresInSeconds: payload.data.expiresIn,
    });

    return {
      endpoint: payload.data.endpoint,
      token: payload.data.token,
      expiresAt,
    };
  }

  /** The staged import is never added to the SDK's unconditional CRUD queue. */
  async uploadProfileImport(request: ProfileImportSyncRequest) {
    this.signal.throwIfAborted();
    const token = await this.credentialProvider.getAccessToken();
    this.signal.throwIfAborted();
    if (!token) throw new ResultErrorException('IMPORT_REAUTH_REQUIRED', 'IMPORT_REAUTH_REQUIRED');

    let response: Response;
    try {
      response = await fetch(`${this.apiBaseUrl}/powersync/crud`, {
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]),
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
    } catch {
      throw new ResultErrorException('IMPORT_SYNC_INTERRUPTED', 'IMPORT_SYNC_INTERRUPTED');
    }
    const raw = (await response.json().catch(() => null)) as {
      ok?: unknown;
      data?: { profileImportReceipt?: unknown };
      error?: { context?: { code?: unknown } };
    } | null;
    if (!response.ok || raw?.ok !== true) {
      const remoteCode = raw?.error?.context?.code;
      const code =
        typeof remoteCode === 'string' &&
        [
          'TARGET_CHANGED',
          'TARGET_NOT_EMPTY',
          'TARGET_UNKNOWN',
          'TARGET_UNAVAILABLE',
          'IMPORT_REQUEST_CONFLICT',
        ].includes(remoteCode)
          ? remoteCode
          : response.status === 403
            ? 'TARGET_UNAVAILABLE'
            : 'IMPORT_SYNC_INTERRUPTED';
      throw new ResultErrorException(code, code);
    }
    const receipt = ProfileImportSyncReceiptSchema.parse(raw.data?.profileImportReceipt);
    const key = profileImportSyncReadbackKey(request);
    if (
      receipt.batchId !== key.batchId ||
      receipt.expectedRevision !== key.expectedRevision ||
      receipt.sourceDigest !== key.sourceDigest ||
      receipt.operationsDigest !== key.operationsDigest ||
      receipt.operationCount !== key.operationCount ||
      BigInt(receipt.acceptedRevision) <= BigInt(key.expectedRevision)
    )
      throw new ResultErrorException('IMPORT_VERIFICATION_FAILED', 'IMPORT_VERIFICATION_FAILED');
    return receipt;
  }

  /**
   * Uploads local CRUD operations to the backend, one batched request per pass.
   * The API's `/powersync/crud` endpoint applies every transaction of the request
   * inside a single Prisma $transaction, so a backlog drains in a few round trips
   * instead of one per local SQLite transaction.
   */
  async uploadData(database: AbstractPowerSyncDatabase): Promise<void> {
    this.signal.throwIfAborted();
    const accessToken = await this.credentialProvider.getAccessToken();
    this.signal.throwIfAborted();

    if (!accessToken) {
      const error = new Error('[PowerSync] No cloud-eligible access token — cannot upload data');
      recordUploadFailure(error);
      refreshSyncHealthInBackground();
      throw error;
    }

    let maxOps = UPLOAD_BATCH_MAX_OPS;
    while (true) {
      try {
        this.signal.throwIfAborted();
        const batch = await collectCrudUploadBatch(database, maxOps);
        if (!batch) return;
        const { ops } = batch;

        const tableCounts = ops.reduce<Record<string, number>>((acc, op) => {
          acc[op.type] = (acc[op.type] ?? 0) + 1;
          return acc;
        }, {});
        const includesGoals = Object.keys(tableCounts).some((table) => table.includes('goal'));
        syncLogger.info('Uploading CRUD batch', {
          opCount: ops.length,
          txCount: batch.transactions.length,
          tableCounts,
          includesGoals,
        });

        const response = await fetch(`${this.apiBaseUrl}/powersync/crud`, {
          // A batch carries many more ops than a single local transaction, so it
          // may legitimately take longer than one round trip of server work.
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            transactions: batch.transactions.map(({ transactionId, ops }) => ({
              transactionId,
              ops,
            })),
          }),
        });

        if (response.status === 401) this.credentialProvider.onUnauthorized?.();
        // A gateway may impose a lower body limit. Retry a strictly shorter
        // prefix without acknowledging anything. A single local transaction
        // is indivisible: propagate its 413 and preserve the entire queue.
        if (response.status === 413 && batch.transactions.length > 1) {
          await response.body?.cancel();
          maxOps = Math.floor(ops.length / 2);
          continue;
        }
        if (response.status === 409) {
          const conflict: unknown = await response.json().catch(() => null);
          if (await recoverLabelCanonicalId(database, ops, conflict)) continue;
          if (await recoverPreferenceCanonicalId(database, ops, conflict)) {
            // Migration retains every queued operation. Reacquire the SDK
            // transaction and upload its canonical IDs; never complete a 409.
            continue;
          }
          const preferenceConflict = await resolvePreferenceRevisionConflict(
            database,
            ops,
            conflict,
          );
          if (preferenceConflict) {
            // The stale preference chain has been journalled and the local
            // intent rebased onto the latest server revision. Reacquire the
            // rewritten head and keep draining the rest of the queue.
            syncLogger.warn('Converged stale preference upload onto latest revision', {
              namespace: preferenceConflict.namespace,
              expectedRevision: preferenceConflict.expectedRevision,
              latestRevision: preferenceConflict.latestRevision,
              convergedRevision: preferenceConflict.convergedRevision,
            });
            continue;
          }
          const rowConflict = await resolveRowVersionConflict(database, ops, conflict);
          if (rowConflict) {
            // ADR-125: the stored revision already won. Retrying the stale
            // upload can never succeed, so the rejected payloads are journalled
            // and only their queued ops are dropped; the pending download
            // brings the winning revision into the local view.
            syncLogger.warn('Stale row version upload rejected', {
              table: rowConflict.table,
              rowId: rowConflict.rowId,
              operation: rowConflict.operation,
              incomingVersion: rowConflict.incomingVersion,
              currentVersion: rowConflict.currentVersion,
              reason: rowConflict.reason,
            });
            continue;
          }
          throw Object.assign(
            new Error('[PowerSync] CRUD conflict requires resolution; queued edits retained'),
            { name: 'PowerSyncError', status: 409 },
          );
        }
        if (response.status === 422) {
          const rejection: unknown = await response.json().catch(() => null);
          const persisted = await persistRejectedTransaction(database, batch, rejection);
          if (persisted) {
            // The server rolled back this original local transaction because one
            // op is permanently invalid. Its failure evidence is journalled and
            // only that transaction is dropped; the rest keep uploading.
            syncLogger.warn('Permanently rejected upload transaction quarantined', {
              transactionIndex: persisted.transactionIndex,
              transactionCount: persisted.transactionCount,
              table: persisted.operation.type,
              operation: persisted.operation.op,
              rowId: persisted.operation.id,
              prismaCode: persisted.prismaCode,
            });
            continue;
          }
        }
        if (!response.ok) {
          throw Object.assign(new Error(`[PowerSync] CRUD upload failed: ${response.status}`), {
            name: 'PowerSyncError',
            status: response.status,
          });
        }

        // complete() also drops all preceding transactions. A lost response
        // followed by new edits may yield a receipt for the old prefix only.
        // Validate order and identity before advancing even a single SDK row.
        const receipt = (await response.json()) as {
          ok?: boolean;
          data?: { transactionIds?: unknown };
        };
        const accepted = receipt?.data?.transactionIds;
        if (
          receipt?.ok !== true ||
          !Array.isArray(accepted) ||
          !accepted.length ||
          accepted.some((id, index) => id !== batch.transactions[index]?.transactionId)
        )
          throw new Error('[PowerSync] Invalid CRUD transaction receipt; queued edits retained');

        const prefix = batch.transactions.slice(0, accepted.length);
        syncLogger.info('CRUD batch uploaded successfully', {
          opCount: prefix.reduce((n, tx) => n + tx.ops.length, 0),
          txCount: prefix.length,
          includesGoals,
        });
        await prefix[prefix.length - 1]!.transaction.complete();
        recordUploadSuccess();
        refreshSyncHealthInBackground();
      } catch (error) {
        console.error('[PowerSync] CRUD upload error:', error);
        recordUploadFailure(error);
        refreshSyncHealthInBackground();
        throw error;
      }
    }
  }
}

// ──────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────

/**
 * Opens the PowerSync database in local-only mode (no sync).
 *
 * Used whenever a Profile is unlocked before cloud connectivity is available.
 *
 * @param dbPath - Required per-profile database path.
 */
export async function openPowerSyncLocalOnly(dbPath: string): Promise<PowerSyncDatabase> {
  const resolvedDbPath = path.resolve(dbPath);
  let instance = powerSyncInstance;
  if (instance?.phase === 'closing') {
    await instance.closing;
    return openPowerSyncLocalOnly(resolvedDbPath);
  }
  if (instance?.phase === 'close-failed') {
    throw new Error('PowerSync database close failed; retry shutdown before opening a Profile');
  }
  if (instance && instance.path !== resolvedDbPath) {
    throw new Error(
      `PowerSync database is already open for another profile: ${instance.path} != ${resolvedDbPath}`,
    );
  }
  if (!instance) {
    const db = createPowerSyncDatabase(ensureDbDirectory(resolvedDbPath));
    resetUploadTelemetry();
    instance = {
      db,
      path: resolvedDbPath,
      phase: 'opening',
      ready: Promise.resolve().then(async () => {
        await db.waitForReady();
        // API snapshots omit the publisher's client ID. Repair previously installed copies too.
        await db.execute("INSERT OR IGNORE INTO ps_kv (key, value) VALUES ('client_id', uuid())");
      }),
      syncConnected: false,
      syncTail: Promise.resolve(),
      syncGeneration: 0,
      syncController: null,
      disconnecting: null,
      closing: null,
    };
    // Own the path and DB before the first await, including failed/late opens.
    powerSyncInstance = instance;
  }
  try {
    await instance.ready;
    if (
      powerSyncInstance !== instance ||
      (instance.phase !== 'opening' && instance.phase !== 'open')
    ) {
      throw new Error('PowerSync database opening was cancelled by Profile shutdown');
    }
    if (instance.phase === 'opening') {
      startChangeBroadcast(instance.db);
      startSyncStatusLogging(instance.db);
      instance.phase = 'open';
      console.log('[PowerSync] Local-only Profile database ready');
      startupDiagnostics.mark('database-ready');
    }
    return instance.db;
  } catch (error) {
    if (instance.phase === 'opening') {
      await closeProfileDatabase(instance).catch((closeError) => {
        console.error('[PowerSync] Failed to close an unready database', closeError);
      });
    }
    throw error;
  }
}

function requireOpenInstance(instance: ProfileDatabaseInstance): void {
  if (powerSyncInstance !== instance || instance.phase !== 'open') {
    throw new Error('PowerSync operation requires the current open Profile database');
  }
}

function runSyncOperation<T>(
  instance: ProfileDatabaseInstance,
  operation: () => Promise<T>,
): Promise<T> {
  const task = instance.syncTail.then(() => {
    requireOpenInstance(instance);
    return operation();
  });
  instance.syncTail = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function closeProfileDatabase(instance: ProfileDatabaseInstance): Promise<void> {
  if (instance.closing) return instance.closing;
  instance.phase = 'closing';
  instance.syncController?.abort();
  const closing = (async () => {
    try {
      // Abort the SDK connection before draining it: connect() may itself be
      // waiting for disconnect to signal cancellation.
      await instance.ready.catch(() => undefined);
      try {
        await stopSync(instance);
      } finally {
        try {
          stopChangeBroadcast();
          stopSyncStatusLogging();
        } finally {
          await instance.db.close();
          await closePowerSyncHttpTransport().catch(() => {
            syncLogger.warn('PowerSync HTTP transport cleanup failed after database close');
          });
        }
      }
      if (powerSyncInstance === instance) powerSyncInstance = null;
      resetUploadTelemetry();
      notifySyncHealth({
        phase: 'idle',
        hasSynced: false,
      });
      console.log('[PowerSync] Profile database closed (data preserved)');
    } catch (error) {
      // Keep ownership so a retry can close it; a new Profile must not hide it.
      instance.phase = 'close-failed';
      throw error;
    } finally {
      instance.closing = null;
    }
  })();
  instance.closing = closing;
  return closing;
}

/**
 * Ensures the PowerSync database is running in sync mode.
 *
 * Requires an already prepared local-only profile database (from
 * `openPowerSyncLocalOnly`). Promotes it by attaching a connector.
 */
export async function ensurePowerSyncSyncMode(
  credentialProvider: CloudCredentialProvider,
  options?: {
    notificationScope?: 'desktop-local';
    profileImportScope?: Omit<ProfileImportCheckpointScope, 'profileGeneration'>;
  },
): Promise<PowerSyncDatabase> {
  const instance = powerSyncInstance;
  if (!instance || instance.phase !== 'open') {
    throw new Error('PowerSync sync mode requires an already prepared profile-local database');
  }

  const generation = instance.syncGeneration;
  const assertSyncCurrent = () => {
    requireOpenInstance(instance);
    if (instance.syncGeneration !== generation)
      throw new Error('PowerSync connection was cancelled');
  };
  return runSyncOperation(instance, async () => {
    await instance.disconnecting;
    assertSyncCurrent();
    if (instance.syncConnected) {
      if (instance.notificationSyncScope !== options?.notificationScope) {
        throw new Error('Disconnect PowerSync before changing notification scope');
      }
      return instance.db;
    }
    await purgeNonSyncableLocalCrud(instance.db);
    // Canonical preference CRUD must be reconciled with server authority, not
    // deleted using bucket metadata: it may contain real offline user edits.
    assertSyncCurrent();
    const controller = new AbortController();
    instance.syncController = controller;
    const connector = new DesktopPowerSyncConnector(credentialProvider, controller.signal);
    instance.importConnector = options?.profileImportScope ? connector : undefined;
    instance.disposeImportCheckpoint?.();
    instance.importCheckpoint = undefined;
    instance.disposeImportCheckpoint = undefined;
    if (options?.profileImportScope) {
      const tracker = createProfileImportCheckpointTracker(
        { ...options.profileImportScope, profileGeneration: randomUUID() },
        instance.db.currentStatus,
      );
      instance.importCheckpoint = tracker;
      instance.disposeImportCheckpoint = instance.db.registerListener({
        statusChanged: tracker.observe,
      });
    }
    if (options?.notificationScope) {
      await instance.db.connect(connector, {
        params: { notification_scope: options.notificationScope },
      });
    } else {
      await instance.db.connect(connector);
    }
    assertSyncCurrent();
    // SDK connect() may resolve after an initial download error. This only
    // records that the connector was attached, NOT that the cloud is hydrated.
    instance.notificationSyncScope = options?.notificationScope;
    instance.syncConnected = true;
    // The connector is attached; an unreadable upload queue only leaves the
    // status projection unknown, so it is reported instead of failing the
    // promotion with a fabricated pending count.
    const health = await projectSyncHealth(instance.db).catch((error) => {
      warnSyncHealthFailure('Sync health projection failed after connecting', error);
      return null;
    });
    if (health) {
      syncLogger.info('Sync connector attached; first-download status', health);
      notifySyncHealth(health);
    }
    console.log('[PowerSync] Promoted to sync mode');
    startupDiagnostics.mark('sync-ready');
    return instance.db;
  });
}

/** Disconnect cloud sync while keeping the active Profile database open locally. */
export async function disablePowerSyncSyncMode(): Promise<void> {
  const instance = powerSyncInstance;
  if (!instance || instance.phase !== 'open') return;
  await stopSync(instance);
  // The cloud session is already gone; an unreadable upload queue only leaves
  // the status projection unknown.
  const health = await getCurrentSyncHealth().catch((error) => {
    warnSyncHealthFailure('Sync health projection failed after disconnecting', error);
    return null;
  });
  if (health) notifySyncHealth(health);
  console.log('[PowerSync] Cloud sync disconnected; local Profile remains open');
}

async function stopSync(instance: ProfileDatabaseInstance): Promise<void> {
  instance.syncGeneration++;
  instance.disposeImportCheckpoint?.();
  instance.disposeImportCheckpoint = undefined;
  instance.importCheckpoint = undefined;
  instance.importConnector = undefined;
  instance.syncController?.abort();
  instance.syncController = null;
  instance.syncConnected = false;
  const inFlight = instance.syncTail;
  if (!instance.disconnecting) {
    const disconnecting = instance.db.disconnect().finally(() => {
      if (instance.disconnecting === disconnecting) instance.disconnecting = null;
    });
    instance.disconnecting = disconnecting;
  }
  await Promise.all([instance.disconnecting, inFlight]);
}

function currentProfileImportConnection() {
  const instance = powerSyncInstance;
  const tracker = instance?.importCheckpoint;
  const connector = instance?.importConnector;
  if (!instance?.syncConnected || instance.phase !== 'open' || !tracker || !connector) return null;
  const isCurrent = () =>
    powerSyncInstance === instance &&
    instance.importCheckpoint === tracker &&
    instance.importConnector === connector &&
    instance.phase === 'open' &&
    instance.syncConnected;
  const assertCurrent = () => {
    if (!isCurrent()) throw new ResultErrorException('TARGET_UNKNOWN', 'TARGET_UNKNOWN');
  };
  const observe = async (
    tx?: IElectronDatabaseTransaction,
    key?: ProfileImportSyncReadbackKey,
  ): Promise<ProfileImportCheckpointObservation> => {
    if (!isCurrent()) return { state: 'unknown' };
    tracker.observe(instance.db.currentStatus);
    const result = await tracker.read(
      tx ? { readTransaction: (work) => work(tx) } : instance.db,
      key,
    );
    return isCurrent() ? result : { state: 'unknown' };
  };
  return { db: instance.db, connector, assertCurrent, observe };
}

export async function readCurrentProfileImportCheckpoint(
  readback?: ProfileImportSyncReadbackKey,
): Promise<ProfileImportCheckpointObservation> {
  return (
    (await currentProfileImportConnection()?.observe(undefined, readback)) ?? { state: 'unknown' }
  );
}

/** Recheck scope/checkpoint inside the SQLite transaction used by the import owner. */
export async function withCurrentProfileImportTransaction<T>(
  mode: 'read' | 'write',
  work: (
    tx: IElectronDatabaseTransaction,
    observe: (key?: ProfileImportSyncReadbackKey) => Promise<ProfileImportCheckpointObservation>,
  ) => Promise<T>,
) {
  const active = currentProfileImportConnection();
  if (!active) throw new ResultErrorException('TARGET_UNKNOWN', 'TARGET_UNKNOWN');
  const execute = async (tx: IElectronDatabaseTransaction) => {
    active.assertCurrent();
    const result = await work(tx, (key) => active.observe(tx, key));
    active.assertCurrent();
    return result;
  };
  return mode === 'write'
    ? active.db.writeTransaction(execute)
    : active.db.readTransaction(execute);
}

export async function uploadCurrentProfileImport(
  scope: { profileId: string; identityId: string },
  request: ProfileImportSyncRequest,
) {
  const active = currentProfileImportConnection();
  const observation = await active?.observe();
  if (
    !active ||
    observation?.state !== 'observed' ||
    observation.proof.profileId !== scope.profileId ||
    observation.proof.identityId !== scope.identityId
  )
    throw new ResultErrorException('TARGET_UNKNOWN', 'TARGET_UNKNOWN');
  active.assertCurrent();
  const receipt = await active.connector.uploadProfileImport(request);
  active.assertCurrent();
  return receipt;
}

/**
 * Gracefully shuts down the PowerSync database WITHOUT wiping local data.
 * Use on app quit to preserve the sync cache for the next cold start.
 */
export async function shutdownPowerSync(): Promise<void> {
  if (powerSyncInstance) await closeProfileDatabase(powerSyncInstance);
}

/**
 * Returns the active PowerSync database instance, or null if not connected.
 */
export function getPowerSyncDatabase(): PowerSyncDatabase | null {
  return powerSyncInstance?.phase === 'open' ? powerSyncInstance.db : null;
}

// ──────────────────────────────────────────────
// Change Broadcast
// ──────────────────────────────────────────────

/** Unsubscribe handle returned by onChange; stored so we can tear it down. */
let onChangeDispose: (() => void) | null = null;
let onSyncStatusDispose: (() => void) | null = null;

const syncHealthListeners = new Set<(health: SafeSyncHealth) => void>();

function warnSyncHealthFailure(message: string, error: unknown): void {
  syncLogger.warn(message, { errorType: error instanceof Error ? error.name : typeof error });
}

function notifySyncHealth(health: SafeSyncHealth): void {
  for (const listener of syncHealthListeners) {
    try {
      listener(health);
    } catch (error) {
      warnSyncHealthFailure('PowerSync health listener failed', error);
    }
  }
}

/**
 * Re-read the health projection in the background. An unreadable upload queue
 * rejects the projection; the caller keeps its own work and the failure is
 * reported instead of a status that claims an empty queue.
 */
function refreshSyncHealthInBackground(): void {
  void refreshSyncHealth().catch((error) => {
    warnSyncHealthFailure('Sync health refresh failed', error);
  });
}

/**
 * Project the SDK download status plus the upload queue and the last upload
 * observations into one sanitized health record. Callers that observe a status
 * event pass it through so each transition reports the status it carried, not
 * whatever `currentStatus` happens to be once the queue read resolves.
 *
 * An unreadable upload queue has an unknown pending count, not a count of
 * zero: the projection rejects instead of reporting a Profile as fully synced.
 */
async function projectSyncHealth(
  db: PowerSyncDatabase,
  status: PowerSyncStatusLike = db.currentStatus,
): Promise<SafeSyncHealth> {
  const pendingCount = await countPendingSyncChanges(db);
  return describePowerSyncStatus(status, uploadHealthProjection(pendingCount));
}

/**
 * Every local change still waiting for the cloud on the active Profile:
 * syncable CRUD rows plus the profile-sync outbox and a pending avatar.
 *
 * A failed queue read is an unknown, never a count of zero: the removal and
 * sign-out guards turn this rejection into a retryable failure instead of
 * deleting a Profile whose offline edits are still queued. The same applies to
 * a Profile whose database is not open — there is no queue to observe.
 */
export async function getPendingUploadCount(): Promise<number> {
  const instance = powerSyncInstance;
  if (!instance || instance.phase !== 'open')
    throw new Error('Pending upload count requires an open Profile database');
  return countPendingSyncChanges(instance.db);
}

/** Sanitized snapshot of the active Profile's business sync state. */
export async function getCurrentSyncHealth(): Promise<SafeSyncHealth> {
  const instance = powerSyncInstance;
  if (!instance || instance.phase !== 'open') {
    // Without an open database the upload side is not observable at all, so
    // the record omits it instead of claiming an empty queue.
    return { phase: 'idle', hasSynced: false };
  }
  return projectSyncHealth(instance.db);
}

/**
 * Subscribe the shell to sanitized PowerSync status changes. The listener is
 * called immediately with the current state so a late subscriber never waits
 * for the next SDK event.
 */
export function subscribeSyncHealth(listener: (health: SafeSyncHealth) => void): () => void {
  syncHealthListeners.add(listener);
  void getCurrentSyncHealth()
    .then(listener)
    .catch((error) => {
      warnSyncHealthFailure('Initial sync health read failed', error);
    });
  return () => {
    syncHealthListeners.delete(listener);
  };
}

/**
 * Re-read and broadcast the current health. The SDK owns retry timing; this
 * only gives "sync now" an immediate status projection without inventing a
 * second sync engine.
 *
 * An unreadable upload queue rejects: the caller must not broadcast a status
 * that claims the Profile has nothing left to upload.
 */
export async function refreshSyncHealth(): Promise<SafeSyncHealth> {
  const health = await getCurrentSyncHealth();
  notifySyncHealth(health);
  return health;
}

function syncHealthChangeKey(health: SafeSyncHealth): string {
  return [
    health.phase,
    health.hasSynced,
    health.lastSyncedAt,
    health.errorType,
    health.errorCode,
    health.httpStatus,
    health.upload?.pendingCount,
    health.upload?.lastUploadedAt,
    health.upload?.lastFailureAt,
    health.upload?.failureCode,
  ].join(':');
}

function startSyncStatusLogging(db: PowerSyncDatabase): void {
  if (onSyncStatusDispose) return;
  let previous: string | null = null;
  const inspect = (status: PowerSyncStatusLike) => {
    void projectSyncHealth(db, status)
      .then((health) => {
        const key = syncHealthChangeKey(health);
        if (key === previous) return;
        previous = key;
        if (health.phase === 'download_error') {
          syncLogger.warn('PowerSync download failed; SDK may retry', health);
        } else if (health.phase === 'upload_error') {
          syncLogger.warn('PowerSync upload failed; SDK may retry', health);
        } else {
          syncLogger.info('PowerSync download state changed', health);
        }
        notifySyncHealth(health);
      })
      .catch((error) => {
        warnSyncHealthFailure('PowerSync sync status projection failed', error);
      });
  };
  onSyncStatusDispose = db.registerListener({ statusChanged: inspect });
  inspect(db.currentStatus);
}

function stopSyncStatusLogging(): void {
  const dispose = onSyncStatusDispose;
  onSyncStatusDispose = null;
  dispose?.();
}

/**
 * Starts listening for table changes on the PowerSync database and
 * broadcasts `db:changed` events to all renderer windows.
 *
 * The event payload is `{ tables: string[] }` — table names only.
 * Renderers re-fetch affected data via their existing IPC adapters.
 */
function startChangeBroadcast(db: PowerSyncDatabase): void {
  if (onChangeDispose) return; // already listening

  onChangeDispose = db.onChange(
    {
      onChange: (event) => {
        const tables = [...new Set(event.changedTables.map(normalizePowerSyncTableName))];
        if (tables.length === 0) return;

        const includesGoals = tables.some((table) => table.includes('goal'));
        console.log('[PowerSync] Changed tables detected', {
          tables,
          includesGoals,
        });

        // Broadcast to every open BrowserWindow
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('db:changed', { tables });
          }
        }

        // Local writes change the upload queue depth; keep the indicator honest
        // without waiting for the next SDK status event.
        refreshSyncHealthInBackground();
      },
    },
    { tables: [...POWER_SYNC_CHANGE_TABLES] },
  );

  console.log('[PowerSync] Change broadcast started');
}

/**
 * Stops the change broadcast listener.
 */
function stopChangeBroadcast(): void {
  if (onChangeDispose) {
    const dispose = onChangeDispose;
    onChangeDispose = null;
    dispose();
    console.log('[PowerSync] Change broadcast stopped');
  }
}
