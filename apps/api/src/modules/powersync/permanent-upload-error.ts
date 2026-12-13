/**
 * A PowerSync upload row that can never be applied.
 *
 * The same payload fails on every retry, so the upload must not be retried
 * forever: the API quarantines the offending local transaction (HTTP 422) and
 * the client keeps draining the rest of its queue. A plain `Error` is not a
 * permanent-data signal and used to surface as a 500, which wedged the whole
 * upload queue behind one poisoned row.
 */
export class PowerSyncPermanentUploadError extends Error {
  readonly code = 'sync_permanent_row';

  constructor(message: string) {
    super(message);
    this.name = 'PowerSyncPermanentUploadError';
  }
}
