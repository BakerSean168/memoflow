import { createHash } from 'node:crypto';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  canonicalProfileImportSyncOperations,
  PROFILE_IMPORT_SYNC_MAX_BYTES,
  ProfileImportSyncOperationSchema,
  ProfileImportSyncRequestSchema,
  type ProfileImportSyncReadbackKey,
  type ProfileImportSyncRequest,
} from '@memoflow/data-portability-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import type { ProfileImportCheckpointObservation } from './profile-import-checkpoint';

type ImportProof = Extract<ProfileImportCheckpointObservation, { state: 'observed' }>['proof'];

export function profileImportSyncReadbackKey(
  request: ProfileImportSyncRequest,
): ProfileImportSyncReadbackKey {
  const { batchId, expectedRevision, sourceDigest } = request.profileImport;
  const { ops } = request.transactions[0];
  return {
    batchId,
    expectedRevision,
    sourceDigest,
    operationsDigest: createHash('sha256')
      .update(canonicalProfileImportSyncOperations(ops))
      .digest('hex'),
    operationCount: ops.length,
  };
}

function fail(code: string): never {
  throw new ResultErrorException(code, code);
}

export function assertProfileImportEmpty(
  observation: ProfileImportCheckpointObservation,
  scope: { profileId: string; identityId: string },
) {
  if (
    observation.state !== 'observed' ||
    observation.proof.profileId !== scope.profileId ||
    observation.proof.identityId !== scope.identityId
  )
    fail('TARGET_UNKNOWN');
  if (observation.summary.state !== 'empty') fail('TARGET_NOT_EMPTY');
  return observation.proof;
}

export function bindProfileImportTransaction(tx: IElectronDatabaseTransaction): IElectronDatabase {
  return {
    execute: (sql, params) => tx.execute(sql, params),
    get: (sql, params) => tx.get(sql, params),
    getAll: (sql, params) => tx.getAll(sql, params),
    getOptional: (sql, params) => tx.getOptional(sql, params),
    writeTransaction: (work) => work(tx),
    readTransaction: (work) => work(tx),
  };
}

export function readStagedProfileImport(
  db: Pick<IElectronDatabaseTransaction, 'getOptional'>,
  batchId: string,
) {
  return db.getOptional<{ encrypted_intent: string }>(
    'SELECT encrypted_intent FROM profile_import_local_intents WHERE id = ?',
    [batchId],
  );
}

/**
 * The caller holds the Profile exclusive lock and a single write transaction.
 * PowerSync's logical views emit the exact SDK PUTs, but a rolled-back
 * savepoint prevents staged facts (and their CRUD) from becoming visible.
 */
export async function stageProfileImport<T>(
  tx: IElectronDatabaseTransaction,
  input: {
    proof: ImportProof;
    observe: () => Promise<ProfileImportCheckpointObservation>;
    batchId: string;
    sourceDigest: string;
    apply: (db: IElectronDatabase) => Promise<T>;
    seal: (intent: { request: ProfileImportSyncRequest; result: T }) => string;
  },
): Promise<void> {
  const requireUnchangedProof = async () => {
    const latest = assertProfileImportEmpty(await input.observe(), input.proof);
    if (
      latest.profileGeneration !== input.proof.profileGeneration ||
      latest.businessRevision !== input.proof.businessRevision ||
      latest.writeGeneration !== input.proof.writeGeneration ||
      JSON.stringify(latest.watermarks) !== JSON.stringify(input.proof.watermarks)
    )
      fail('TARGET_CHANGED');
    return latest;
  };
  const latest = await requireUnchangedProof();

  if (await readStagedProfileImport(tx, input.batchId)) fail('IMPORT_REQUEST_CONFLICT');

  await tx.execute('SAVEPOINT profile_import_stage');
  // Owner repositories use writeTransaction/readTransaction. Keep these
  // inside the existing snapshot instead of acquiring another connection.
  const bound = bindProfileImportTransaction(tx);
  const result = await input.apply(bound);
  const rows = await tx.getAll<{ data: string }>('SELECT data FROM ps_crud ORDER BY id LIMIT 1001');
  if (rows.length > 1000) fail('IMPORT_LIMIT_EXCEEDED');
  if (!rows.length) fail('IMPORT_UNSUPPORTED_CAPABILITY');
  const ops = rows.map(({ data }) => {
    const parsed = ProfileImportSyncOperationSchema.safeParse(JSON.parse(data));
    if (!parsed.success) fail('IMPORT_UNSUPPORTED_CAPABILITY');
    return parsed.data;
  });
  const request = ProfileImportSyncRequestSchema.parse({
    profileImport: {
      protocolVersion: 1,
      batchId: input.batchId,
      expectedRevision: latest.businessRevision,
      sourceDigest: input.sourceDigest,
    },
    transactions: [{ ops }],
  });
  if (Buffer.byteLength(JSON.stringify(request), 'utf8') > PROFILE_IMPORT_SYNC_MAX_BYTES)
    fail('IMPORT_LIMIT_EXCEEDED');
  // On any exception the outer PowerSync transaction rolls back, including
  // queued CRUD. On success none of the trial rows survive the savepoint.
  await tx.execute('ROLLBACK TO profile_import_stage');
  await tx.execute('RELEASE profile_import_stage');
  await requireUnchangedProof();
  await tx.execute(
    'INSERT INTO profile_import_local_intents (id, encrypted_intent) VALUES (?, ?)',
    [input.batchId, input.seal({ request, result })],
  );
}
