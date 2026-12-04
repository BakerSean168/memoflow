import {
  BusinessDataOwnerSchema,
  BusinessDataSummarySchema,
  type BusinessDataSummary,
} from '@memoflow/account-contracts';
import {
  ProfileImportSyncReceiptSchema,
  type ProfileImportSyncReadbackKey,
  type ProfileImportSyncReceipt,
} from '@memoflow/data-portability-contracts';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { fullDownloadCheckpoint, type PowerSyncStatusLike } from './powersync-health';

const coverageVersion = 1;
const decimal = /^\d+$/;

export interface ProfileImportCheckpointScope {
  readonly profileId: string;
  readonly identityId: string;
  /** Identifies this particular open database and authenticated connection. */
  readonly profileGeneration: string;
}

export type ProfileImportCheckpointObservation =
  | { readonly state: 'unknown' }
  | {
      readonly state: 'observed';
      readonly proof: ProfileImportCheckpointScope & {
        readonly stream: 'user_data';
        readonly coverageVersion: 1;
        readonly revisionCoverageVersion: 1;
        readonly businessRevision: string;
        readonly checkpoint: number;
        readonly watermarks: readonly { name: string; applied: string }[];
        readonly writeGeneration: string;
      };
      readonly summary: BusinessDataSummary;
      readonly replicatedAcceptance?: ProfileImportSyncReceipt;
    };

const unknown = { state: 'unknown' } as const;

export function createProfileImportCheckpointTracker(
  scope: ProfileImportCheckpointScope,
  initialStatus: PowerSyncStatusLike,
) {
  const timestamp = (status: PowerSyncStatusLike) =>
    status.lastSyncedAt instanceof Date ? status.lastSyncedAt.getTime() : undefined;
  let baseline = timestamp(initialStatus);
  let checkpoint: number | null = null;
  let serial = 0;

  function observe(status: PowerSyncStatusLike): void {
    if (
      !status.connected ||
      status.dataFlowStatus?.downloadError ||
      status.dataFlowStatus?.uploadError
    ) {
      const last = timestamp(status);
      // SDK status can preserve this cached timestamp on reconnect. It
      // cannot by itself admit a new proof after a failed connection.
      if (last !== undefined) baseline = last;
      if (checkpoint !== null) serial++;
      checkpoint = null;
      return;
    }
    const full = fullDownloadCheckpoint(status);
    const next = full !== null && full !== baseline ? full : null;
    if (next !== checkpoint) serial++;
    checkpoint = next;
  }

  return {
    observe,
    /**
     * A fresh SDK checkpoint and all nine owner facts must agree in one
     * SQLite snapshot. This observation is not authorization to import.
     */
    async read(
      db: Pick<IElectronDatabase, 'readTransaction'>,
      readback?: ProfileImportSyncReadbackKey,
    ): Promise<ProfileImportCheckpointObservation> {
      const boundary = checkpoint;
      const observedAt = serial;
      if (boundary === null || !db.readTransaction) return unknown;
      try {
        const result = await db.readTransaction(
          async (tx): Promise<ProfileImportCheckpointObservation> => {
            // The pinned SQLite extension persists the applied watermarks and
            // a monotonic CRUD write generation even after upload deletes rows.
            // Missing/unrecognized metadata fails closed rather than using a clock
            // reading or an empty SQLite file as proxy for replication.
            const buckets = await tx.getAll<{
              name: string;
              applied: string;
              downloaded: string;
              pending: number;
            }>(
              "SELECT name, CAST(last_applied_op AS TEXT) AS applied, CAST(last_op AS TEXT) AS downloaded, pending_delete AS pending FROM ps_buckets WHERE name <> '$local' ORDER BY name",
            );
            if (
              !buckets.length ||
              buckets.some(
                (bucket) =>
                  !decimal.test(bucket.applied) ||
                  bucket.pending !== 0 ||
                  bucket.applied !== bucket.downloaded,
              )
            )
              return unknown;
            const local = await tx.get<{ pending: number; generation: string }>(
              `SELECT (SELECT count(*) FROM ps_crud) AS pending,
             COALESCE((SELECT CAST(seq AS TEXT) FROM sqlite_sequence WHERE name = 'ps_crud'), '0') AS generation`,
            );
            if (local.pending !== 0 || !decimal.test(local.generation)) return unknown;

            const business = await tx.getOptional<{ revision: string; coverage_version: number }>(
              'SELECT CAST(revision AS TEXT) AS revision, coverage_version FROM profile_import_account_revisions WHERE id = ?',
              [scope.identityId],
            );
            if (business?.coverage_version !== 1 || !decimal.test(business.revision))
              return unknown;

            let replicatedAcceptance: ProfileImportSyncReceipt | undefined;
            if (readback) {
              const row = await tx.getOptional(
                `SELECT protocol_version AS protocolVersion, batch_id AS batchId,
                        source_digest AS sourceDigest, operations_digest AS operationsDigest,
                        CAST(expected_revision AS TEXT) AS expectedRevision,
                        CAST(accepted_revision AS TEXT) AS acceptedRevision,
                        operation_count AS operationCount
                 FROM profile_import_sync_receipts WHERE identity_id = ? AND batch_id = ?`,
                [scope.identityId, readback.batchId],
              );
              const parsed = ProfileImportSyncReceiptSchema.safeParse(row);
              if (
                !parsed.success ||
                parsed.data.sourceDigest !== readback.sourceDigest ||
                parsed.data.operationsDigest !== readback.operationsDigest ||
                parsed.data.expectedRevision !== readback.expectedRevision ||
                parsed.data.operationCount !== readback.operationCount ||
                BigInt(parsed.data.acceptedRevision) <= BigInt(parsed.data.expectedRevision) ||
                BigInt(parsed.data.acceptedRevision) > BigInt(business.revision)
              )
                return unknown;
              replicatedAcceptance = parsed.data;
            }

            const rows = await tx.getAll<{
              owner: unknown;
              coverage_version: unknown;
              present: unknown;
            }>(
              'SELECT owner, coverage_version, present FROM profile_import_owner_presence WHERE identity_id = ?',
              [scope.identityId],
            );
            const states = new Map<string, 'empty' | 'non_empty'>();
            for (const row of rows) {
              const owner = BusinessDataOwnerSchema.safeParse(row.owner);
              if (
                !owner.success ||
                row.coverage_version !== coverageVersion ||
                (row.present !== 0 && row.present !== 1) ||
                states.has(owner.data)
              )
                return unknown;
              states.set(owner.data, row.present === 1 ? 'non_empty' : 'empty');
            }
            // Absence is evidence only after backfill has written every Owner's row.
            if (states.size !== BusinessDataOwnerSchema.options.length) return unknown;
            const summary = BusinessDataSummarySchema.parse({
              schemaVersion: 1,
              state: [...states.values()].includes('non_empty') ? 'non_empty' : 'empty',
              observedAt: new Date().toISOString(),
              owners: BusinessDataOwnerSchema.options.map((owner) => ({
                owner,
                state: states.get(owner),
              })),
            });
            return {
              state: 'observed',
              proof: {
                ...scope,
                stream: 'user_data',
                coverageVersion,
                revisionCoverageVersion: 1,
                businessRevision: business.revision,
                checkpoint: boundary,
                watermarks: buckets.map(({ name, applied }) => ({ name, applied })),
                writeGeneration: local.generation,
              },
              summary,
              ...(replicatedAcceptance ? { replicatedAcceptance } : {}),
            };
          },
        );
        return serial === observedAt && checkpoint === boundary ? result : unknown;
      } catch {
        // Fail closed on SQLite permissions, schema drift, or profile shutdown.
        return unknown;
      }
    },
  };
}
