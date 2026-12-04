/** Safe PowerSync download diagnostics: no credentials, owners, URLs or error messages. */
export interface PowerSyncStatusLike {
  readonly connected?: boolean;
  readonly connecting?: boolean;
  readonly hasSynced?: boolean;
  readonly lastSyncedAt?: unknown;
  readonly downloading?: boolean;
  readonly uploading?: boolean;
  readonly dataFlowStatus?: {
    readonly downloadError?: unknown;
    readonly uploadError?: unknown;
  };
}

export type SafeSyncErrorCategory =
  | 'network'
  | 'authorization'
  | 'validation'
  | 'server'
  | 'unknown';

/** Business sync phase; upload debt keeps a completed download from reading as synced. */
export type SafeSyncPhase =
  | 'idle'
  | 'connecting'
  | 'download_error'
  | 'connected'
  | 'synced'
  | 'pending'
  | 'upload_error';

/**
 * Upload-side health. `pendingCount` is syncable CRUD rows still queued for the
 * server; the timestamps and failure summary are the last observed upload
 * attempt. Failure text is categorical only — never a message or URL.
 */
export interface SafeSyncUploadHealth {
  readonly pendingCount: number;
  /** Epoch milliseconds of the last successful CRUD upload. */
  readonly lastUploadedAt?: number;
  /** Epoch milliseconds of the last failed CRUD upload. */
  readonly lastFailureAt?: number;
  readonly failureType?: string;
  readonly failureCode?: string;
  readonly failureHttpStatus?: number;
  readonly failureCategory?: SafeSyncErrorCategory;
}

export interface SafeSyncHealth {
  readonly phase: SafeSyncPhase;
  readonly hasSynced: boolean;
  /** Epoch milliseconds of the last completed sync, when the SDK reports it. */
  readonly lastSyncedAt?: number;
  readonly errorType?: string;
  readonly errorCode?: string;
  readonly httpStatus?: number;
  /** Present whenever the upload side was observable; omitted by older callers. */
  readonly upload?: SafeSyncUploadHealth;
}

const SAFE_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'FetchError',
  'AuthorizationError',
  'PowerSyncError',
]);

const NETWORK_ERROR_TYPES = new Set([
  'TypeError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'FetchError',
]);

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SAFE_POWERSYNC_CODE = /^PSYNC_[A-Z0-9_]{1,32}$/;

function safeLastSyncedAt(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  return null;
}

/** A fully applied SDK boundary, not a connected/session freshness assertion. */
export function fullDownloadCheckpoint(status: PowerSyncStatusLike): number | null {
  const at = status.lastSyncedAt instanceof Date ? status.lastSyncedAt.getTime() : NaN;
  return status.connected === true &&
    status.connecting !== true &&
    status.hasSynced === true &&
    status.downloading === false &&
    status.uploading === false &&
    status.dataFlowStatus?.downloadError == null &&
    status.dataFlowStatus?.uploadError == null &&
    Number.isSafeInteger(at)
    ? at
    : null;
}

export function safeSyncErrorType(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' && SAFE_ERROR_TYPES.has(name) ? name : 'UnknownError';
}

/**
 * Machine-readable transport code (ENOTFOUND, CERT_HAS_EXPIRED, ...) from the
 * error or its cause. Only an allowlisted shape is returned so free-form
 * messages, URLs or credentials can never pass as a code.
 */
export function safeSyncErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidates = [error, (error as { cause?: unknown }).cause];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const code = (candidate as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return undefined;
}

function safeHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  const status = record.status ?? record.statusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : undefined;
}

function categorizeFailure(
  errorType: string | undefined,
  httpStatus: number | undefined,
): SafeSyncErrorCategory {
  if (httpStatus === 401 || httpStatus === 403) return 'authorization';
  if (httpStatus !== undefined) {
    if (httpStatus >= 400 && httpStatus < 500) return 'validation';
    if (httpStatus >= 500) return 'server';
  }
  if (errorType && NETWORK_ERROR_TYPES.has(errorType)) return 'network';
  if (errorType === 'AuthorizationError') return 'authorization';
  return 'unknown';
}

/**
 * Categorical failure summary for an upload attempt. Never carries a message,
 * URL or credential; only the allowlisted error type, a transport-shaped code
 * and a bounded HTTP status.
 */
export function describeUploadFailure(error: unknown): Omit<SafeSyncUploadHealth, 'pendingCount'> {
  const errorType = safeSyncErrorType(error);
  const httpStatus = safeHttpStatus(error);
  const code = safeSyncErrorCode(error);
  return {
    failureType: errorType,
    ...(code ? { failureCode: code } : {}),
    ...(httpStatus !== undefined ? { failureHttpStatus: httpStatus } : {}),
    failureCategory: categorizeFailure(errorType, httpStatus),
  };
}

/** Categorical failure only; never carries a message, URL, or credential. */
export function safeSyncErrorCategory(health: SafeSyncHealth): SafeSyncErrorCategory | null {
  if (health.phase === 'upload_error') {
    return health.upload?.failureCategory ?? 'unknown';
  }
  if (health.phase !== 'download_error') return null;
  if (health.httpStatus === 401 || health.httpStatus === 403) return 'authorization';
  if (health.httpStatus !== undefined) {
    if (health.httpStatus >= 400 && health.httpStatus < 500) return 'validation';
    if (health.httpStatus >= 500) return 'server';
  }
  if (health.errorType && NETWORK_ERROR_TYPES.has(health.errorType)) return 'network';
  if (health.errorType === 'AuthorizationError') return 'authorization';
  return 'unknown';
}

/** Never serialize an SDK Error: message, stack and arbitrary fields can hold bearer tokens. */
export function describePowerSyncStatus(
  status: PowerSyncStatusLike | null | undefined,
  upload?: SafeSyncUploadHealth,
): SafeSyncHealth {
  const hasSynced = status?.hasSynced === true;
  const lastSyncedAt = safeLastSyncedAt(status?.lastSyncedAt);
  const time = lastSyncedAt === null ? {} : { lastSyncedAt };

  const sdkUploadError = status?.dataFlowStatus?.uploadError;
  const sdkFailure = sdkUploadError == null ? null : describeUploadFailure(sdkUploadError);
  const uploadHealth: SafeSyncUploadHealth | undefined =
    upload ??
    (sdkFailure
      ? {
          pendingCount: 0,
          ...(sdkFailure.failureType ? { failureType: sdkFailure.failureType } : {}),
          ...(sdkFailure.failureCode ? { failureCode: sdkFailure.failureCode } : {}),
          ...(sdkFailure.failureHttpStatus !== undefined
            ? { failureHttpStatus: sdkFailure.failureHttpStatus }
            : {}),
          ...(sdkFailure.failureCategory ? { failureCategory: sdkFailure.failureCategory } : {}),
        }
      : undefined);
  const uploadFields = uploadHealth ? { upload: uploadHealth } : {};
  const pendingCount = uploadHealth?.pendingCount ?? 0;
  const uploadFailed =
    sdkUploadError != null ||
    (uploadHealth?.lastFailureAt !== undefined &&
      (uploadHealth.lastUploadedAt === undefined ||
        uploadHealth.lastFailureAt > uploadHealth.lastUploadedAt));

  const error = status?.dataFlowStatus?.downloadError;
  if (error != null) {
    const record = typeof error === 'object' ? (error as Record<string, unknown>) : null;
    const candidateCode = record?.code;
    const httpStatus = record?.status ?? record?.statusCode;
    return {
      phase: 'download_error',
      hasSynced,
      ...time,
      errorType: safeSyncErrorType(error),
      ...(typeof candidateCode === 'string' && SAFE_POWERSYNC_CODE.test(candidateCode)
        ? { errorCode: candidateCode }
        : {}),
      ...(typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 400 &&
      httpStatus <= 599
        ? { httpStatus }
        : {}),
      ...uploadFields,
    };
  }

  const phase: SafeSyncPhase =
    pendingCount > 0 && uploadFailed
      ? 'upload_error'
      : pendingCount > 0
        ? 'pending'
        : status?.connected
          ? hasSynced
            ? 'synced'
            : 'connected'
          : status?.connecting
            ? 'connecting'
            : 'idle';

  return {
    phase,
    hasSynced,
    ...time,
    ...uploadFields,
  };
}
