import { describe, expect, it } from 'vitest';
import { BusinessDataOwnerSchema } from '@memoflow/account-contracts';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { createProfileImportCheckpointTracker } from './profile-import-checkpoint';
import {
  describePowerSyncStatus,
  fullDownloadCheckpoint,
  safeSyncErrorCategory,
  safeSyncErrorCode,
  type SafeSyncHealth,
} from './powersync-health';

describe('PowerSync safe first-download diagnostics', () => {
  it('does not confuse attached or connecting with first download checkpoint', () => {
    expect(
      describePowerSyncStatus({
        connected: false,
        connecting: true,
        hasSynced: false,
      }),
    ).toEqual({ phase: 'connecting', hasSynced: false });
    expect(
      describePowerSyncStatus({
        connected: true,
        connecting: false,
        hasSynced: false,
      }),
    ).toEqual({ phase: 'connected', hasSynced: false });
    expect(
      describePowerSyncStatus({
        connected: true,
        connecting: false,
        hasSynced: true,
      }),
    ).toEqual({ phase: 'synced', hasSynced: true });
  });

  it('requires an applied SDK checkpoint and does not use either queue state or old synced status alone', () => {
    const status = {
      connected: true,
      hasSynced: true,
      downloading: false,
      uploading: false,
      lastSyncedAt: new Date('2026-12-04T00:00:00Z'),
    };
    expect(fullDownloadCheckpoint(status)).toBe(+status.lastSyncedAt);
    expect(fullDownloadCheckpoint({ ...status, lastSyncedAt: undefined })).toBeNull();
    expect(fullDownloadCheckpoint({ ...status, downloading: true })).toBeNull();
    expect(fullDownloadCheckpoint({ ...status, connected: false })).toBeNull();
    expect(fullDownloadCheckpoint({ ...status, uploading: true })).toBeNull();
    expect(
      fullDownloadCheckpoint({ ...status, dataFlowStatus: { downloadError: new Error() } }),
    ).toBeNull();
  });

  it('recognizes SDK download failures without copying secret-bearing error messages or stack', () => {
    const sensitive = 'Bearer secret-never-log-this';
    const error = Object.assign(new Error(sensitive), {
      name: 'FetchError',
      code: 'PSYNC_S2106',
      status: 401,
      stack: sensitive,
      url: 'https://private.example.test?secret=' + sensitive,
    });
    const snapshot = describePowerSyncStatus({
      connected: false,
      connecting: true,
      hasSynced: false,
      dataFlowStatus: { downloadError: error },
    });
    expect(snapshot).toEqual({
      phase: 'download_error',
      hasSynced: false,
      errorType: 'FetchError',
      errorCode: 'PSYNC_S2106',
      httpStatus: 401,
    });
    expect(JSON.stringify(snapshot)).not.toContain(sensitive);
    expect(JSON.stringify(snapshot)).not.toContain('private.example.test');
  });

  it('rejects arbitrary error names, codes and out-of-range status values', () => {
    const details = describePowerSyncStatus({
      dataFlowStatus: {
        downloadError: {
          name: 'secret=someBearerAccessToken',
          code: 'secret=value',
          status: 999,
        },
      },
    });
    expect(details).toEqual({
      phase: 'download_error',
      hasSynced: false,
      errorType: 'UnknownError',
    });
    // Alphanumeric-only secret material must also not masquerade as an error class.
    expect(
      describePowerSyncStatus({
        dataFlowStatus: {
          downloadError: { name: 'MySecretPlainTextTokenABC123' },
        },
      }).errorType,
    ).toBe('UnknownError');
  });

  it('reports no connection for empty/idle SDK status without manufacturing a download', () => {
    expect(describePowerSyncStatus(undefined)).toEqual({
      phase: 'idle',
      hasSynced: false,
    });
    expect(describePowerSyncStatus({})).toEqual({
      phase: 'idle',
      hasSynced: false,
    });
  });

  it('exposes only a finite last-sync timestamp from the SDK', () => {
    const at = new Date('2026-11-07T10:00:00.000Z');
    expect(
      describePowerSyncStatus({
        connected: true,
        hasSynced: true,
        lastSyncedAt: at,
      }),
    ).toEqual({ phase: 'synced', hasSynced: true, lastSyncedAt: at.getTime() });
    expect(
      describePowerSyncStatus({
        connected: true,
        hasSynced: true,
        lastSyncedAt: 'not-a-date',
      }),
    ).toEqual({ phase: 'synced', hasSynced: true });
    expect(
      describePowerSyncStatus({
        connected: true,
        hasSynced: true,
        lastSyncedAt: Number.NaN,
      }),
    ).toEqual({ phase: 'synced', hasSynced: true });
  });

  it('keeps only a transport-shaped code from the error or its cause', () => {
    expect(
      safeSyncErrorCode(
        Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ENOTFOUND' },
        }),
      ),
    ).toBe('ENOTFOUND');
    expect(safeSyncErrorCode({ code: 'CERT_HAS_EXPIRED' })).toBe('CERT_HAS_EXPIRED');
    expect(safeSyncErrorCode({ code: 'secret token with spaces' })).toBeUndefined();
    expect(safeSyncErrorCode({ code: 'Bearer abc.def' })).toBeUndefined();
    expect(safeSyncErrorCode(new Error('fetch failed'))).toBeUndefined();
    expect(safeSyncErrorCode(null)).toBeUndefined();
  });

  it('maps download failures to categorical error classes without copying details', () => {
    const health = (error: unknown): SafeSyncHealth =>
      describePowerSyncStatus({
        dataFlowStatus: { downloadError: error },
      });
    expect(safeSyncErrorCategory(health({ name: 'FetchError', status: 401 }))).toBe(
      'authorization',
    );
    expect(safeSyncErrorCategory(health({ name: 'FetchError', status: 422 }))).toBe('validation');
    expect(safeSyncErrorCategory(health({ name: 'FetchError', status: 503 }))).toBe('server');
    expect(safeSyncErrorCategory(health({ name: 'TimeoutError' }))).toBe('network');
    expect(safeSyncErrorCategory(health({ name: 'AuthorizationError' }))).toBe('authorization');
    expect(safeSyncErrorCategory(health({ name: 'OddSecret' }))).toBe('unknown');
    expect(safeSyncErrorCategory({ phase: 'synced', hasSynced: true })).toBeNull();
  });

  it('does not report synced while the upload queue still has rows', () => {
    expect(
      describePowerSyncStatus(
        { connected: true, hasSynced: true, lastSyncedAt: 1_700_000_000_000 },
        { pendingCount: 3, lastUploadedAt: 1_700_000_100_000 },
      ),
    ).toMatchObject({
      phase: 'pending',
      hasSynced: true,
      upload: { pendingCount: 3, lastUploadedAt: 1_700_000_100_000 },
    });
  });

  it('reports upload_error only while a failed upload still has queued rows', () => {
    const failed = describePowerSyncStatus(
      { connected: true, hasSynced: true },
      {
        pendingCount: 2,
        lastUploadedAt: 1_700_000_000_000,
        lastFailureAt: 1_700_000_200_000,
        failureType: 'PowerSyncError',
        failureCode: 'PSYNC_UPLOAD_HTTP',
        failureHttpStatus: 503,
        failureCategory: 'server',
      },
    );
    expect(failed).toMatchObject({
      phase: 'upload_error',
      upload: { pendingCount: 2, failureCategory: 'server' },
    });
    expect(safeSyncErrorCategory(failed)).toBe('server');

    // A later successful upload clears the "persistent failure" reading even if
    // the queue still holds rows the SDK has not picked up yet.
    expect(
      describePowerSyncStatus(
        { connected: true, hasSynced: true },
        {
          pendingCount: 2,
          lastUploadedAt: 1_700_000_300_000,
          lastFailureAt: 1_700_000_200_000,
          failureCategory: 'server',
        },
      ).phase,
    ).toBe('pending');
  });

  it('reports synced only when the download completed and the upload queue is empty', () => {
    expect(
      describePowerSyncStatus(
        { connected: true, hasSynced: true },
        { pendingCount: 0, lastUploadedAt: 1_700_000_000_000 },
      ),
    ).toMatchObject({ phase: 'synced' });
  });
});

describe('Profile import checkpoint', () => {
  const status = {
    connected: true,
    hasSynced: true,
    uploading: false,
    downloading: false,
    lastSyncedAt: new Date('2026-12-04T00:00:00Z'),
  };
  const scope = { identityId: 'owner', profileId: 'profile', profileGeneration: 'one' };
  const owners = BusinessDataOwnerSchema.options.map((owner) => ({
    owner,
    coverage_version: 1,
    present: 0,
  }));
  const later = { ...status, lastSyncedAt: new Date(+status.lastSyncedAt + 1000) };

  function database(
    rows: object[],
    onRead?: () => void,
    covered = true,
  ): Pick<IElectronDatabase, 'readTransaction'> {
    return {
      readTransaction: async (read) =>
        read({
          getAll: async <T>(sql: string) => {
            if (sql.includes('ps_buckets'))
              return [{ name: 'user_data[1]', applied: '99', downloaded: '99', pending: 0 }] as T[];
            onRead?.();
            return rows as T[];
          },
          get: async <T>() => ({ pending: 0, generation: '12' }) as T,
          getOptional: async <T>() =>
            ({ revision: '9007199254740993', coverage_version: covered ? 1 : null }) as T,
          execute: async () => {
            throw new Error('expected a read-only snapshot');
          },
        }),
    };
  }

  it('refuses cached status, missing/unknown/stale owners, and a disconnect during the read', async () => {
    const tracker = createProfileImportCheckpointTracker(scope, status);
    tracker.observe(status);
    expect(await tracker.read(database(owners))).toEqual({ state: 'unknown' });
    tracker.observe(later);
    expect(await tracker.read(database(owners))).toMatchObject({
      state: 'observed',
      summary: { state: 'empty' },
      proof: {
        ...scope,
        checkpoint: +later.lastSyncedAt,
        businessRevision: '9007199254740993',
        writeGeneration: '12',
      },
    });
    expect(await tracker.read(database(owners, undefined, false))).toEqual({ state: 'unknown' });
    for (const bad of [
      owners.slice(1),
      [...owners, owners[0]!],
      [...owners.slice(1), { owner: 'unrecognized', coverage_version: 1, present: 0 }],
      [...owners.slice(1), { ...owners[0], coverage_version: null }],
      [...owners.slice(1), { ...owners[0], coverage_version: 2 }],
    ])
      expect(await tracker.read(database(bad))).toEqual({ state: 'unknown' });

    expect(
      await tracker.read(database(owners, () => tracker.observe({ ...later, connected: false }))),
    ).toEqual({ state: 'unknown' });
    tracker.observe(later);
    expect(await tracker.read(database(owners))).toEqual({ state: 'unknown' });
  });
});
