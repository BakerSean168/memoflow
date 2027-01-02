import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { PreferenceNamespace } from '@memoflow/setting-contracts';
import type {
  IUserPreferenceRepository,
  PreferenceCompareAndSwapResult,
  PreferenceCreateResult,
  PreferenceResetManyResult,
  PreferenceResetRequest,
} from '../../../preferences';
import { UserPreferenceDocument } from '../../../preferences/user-preference-document';
import {
  PowerSyncUserPreferenceMapper,
  type PowerSyncUserPreferenceRow,
} from './powersync-user-preference.mapper';

const FIND_SQL = `SELECT id, identity_id, namespace, payload, revision, created_at, updated_at
FROM user_preference_records
WHERE identity_id = ? AND namespace = ?
LIMIT 1`;

function assertCreateRevision(document: UserPreferenceDocument): void {
  if (document.revision !== 1) {
    throw new TypeError(
      `New preference rows must start at revision 1, got ${String(document.revision)}`,
    );
  }
}

class PreferenceResetConflictSignal extends Error {
  constructor(readonly result: Extract<PreferenceResetManyResult, { kind: 'conflict' }>) {
    super(`Preference reset conflict for ${result.namespace}`);
    this.name = 'PreferenceResetConflictSignal';
  }
}

function assertCasRevision(document: UserPreferenceDocument, expectedRevision: number): void {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new TypeError(`Invalid expected preference revision: ${String(expectedRevision)}`);
  }
  if (document.revision !== expectedRevision + 1) {
    throw new TypeError(
      `Preference CAS must advance exactly one revision: expected ${String(expectedRevision + 1)}, got ${String(document.revision)}`,
    );
  }
}

export class UserPreferencePowerSyncRepository implements IUserPreferenceRepository {
  constructor(private readonly db: IElectronDatabaseTransaction) {}

  async find(
    identityId: string,
    namespace: PreferenceNamespace,
  ): Promise<UserPreferenceDocument | null> {
    const row = await this.db.getOptional<PowerSyncUserPreferenceRow>(FIND_SQL, [
      identityId,
      namespace,
    ]);
    return row ? PowerSyncUserPreferenceMapper.toDomain(row) : null;
  }

  async list(identityId: string): Promise<readonly UserPreferenceDocument[]> {
    const rows = await this.db.getAll<PowerSyncUserPreferenceRow>(
      `SELECT id, identity_id, namespace, payload, revision, created_at, updated_at
       FROM user_preference_records
       WHERE identity_id = ?
       ORDER BY namespace ASC`,
      [identityId],
    );
    return rows.map((row) => PowerSyncUserPreferenceMapper.toDomain(row));
  }

  async create(document: UserPreferenceDocument): Promise<PreferenceCreateResult> {
    assertCreateRevision(document);
    if ('writeTransaction' in this.db) {
      return (this.db as IElectronDatabase).writeTransaction((tx) =>
        new UserPreferencePowerSyncRepository(tx).createInTransaction(document),
      );
    }
    return this.createInTransaction(document);
  }

  private async createInTransaction(
    document: UserPreferenceDocument,
  ): Promise<PreferenceCreateResult> {
    const data = PowerSyncUserPreferenceMapper.toPersistence(document);
    const existing = await this.find(data.identityId, data.namespace);
    if (existing) return { kind: 'exists', document: existing };
    try {
      await this.db.execute(
        `INSERT INTO user_preference_records
           (id, identity_id, namespace, payload, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          data.id,
          data.identityId,
          data.namespace,
          data.payload,
          data.revision,
          data.createdAt,
          data.updatedAt,
        ],
      );
      return { kind: 'created', document };
    } catch (error) {
      // PowerSync/SQLite wrappers do not expose one stable unique-error class.
      // Re-reading the canonical unique key distinguishes a concurrent winner
      // from an unrelated insert failure without swallowing the latter.
      const winner = await this.find(data.identityId, data.namespace);
      if (!winner) throw error;
      return { kind: 'exists', document: winner };
    }
  }

  async compareAndSwap(
    document: UserPreferenceDocument,
    expectedRevision: number,
  ): Promise<PreferenceCompareAndSwapResult> {
    assertCasRevision(document, expectedRevision);
    if ('writeTransaction' in this.db) {
      return (this.db as IElectronDatabase).writeTransaction((tx) =>
        new UserPreferencePowerSyncRepository(tx).compareAndSwapInTransaction(
          document,
          expectedRevision,
        ),
      );
    }
    return this.compareAndSwapInTransaction(document, expectedRevision);
  }

  private async compareAndSwapInTransaction(
    document: UserPreferenceDocument,
    expectedRevision: number,
  ): Promise<PreferenceCompareAndSwapResult> {
    const data = PowerSyncUserPreferenceMapper.toPersistence(document);
    // PowerSync view writes report zero rowsAffected even when the CAS succeeds.
    const { count } = await this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM user_preference_records
       WHERE identity_id = ? AND namespace = ? AND revision = ?`,
      [data.identityId, data.namespace, expectedRevision],
    );
    if (count > 1) {
      throw new Error(`Preference CAS updated ${String(count)} rows for a unique namespace key`);
    }
    if (count === 0) {
      const latest = await this.find(data.identityId, data.namespace);
      return latest ? { kind: 'conflict', latest } : { kind: 'missing' };
    }
    await this.db.execute(
      `UPDATE user_preference_records
       SET payload = ?, revision = ?, updated_at = ?
       WHERE identity_id = ? AND namespace = ? AND revision = ?`,
      [
        data.payload,
        data.revision,
        data.updatedAt,
        data.identityId,
        data.namespace,
        expectedRevision,
      ],
    );

    return { kind: 'updated', document };
  }

  async resetMany(requests: readonly PreferenceResetRequest[]): Promise<PreferenceResetManyResult> {
    if (!('writeTransaction' in this.db)) {
      throw new Error('Atomic preference reset requires a transaction-capable PowerSync database');
    }
    try {
      return await (this.db as IElectronDatabase).writeTransaction(async (tx) => {
        const result = await new UserPreferencePowerSyncRepository(tx).resetManyInTransaction(
          requests,
        );
        if (result.kind === 'conflict') throw new PreferenceResetConflictSignal(result);
        return result;
      });
    } catch (error) {
      if (error instanceof PreferenceResetConflictSignal) return error.result;
      throw error;
    }
  }

  private async resetManyInTransaction(
    requests: readonly PreferenceResetRequest[],
  ): Promise<PreferenceResetManyResult> {
    const documents: UserPreferenceDocument[] = [];
    for (const request of requests) {
      const namespace = request.document.namespace;
      const current = await this.find(request.document.identityId, namespace);

      if (request.expectedRevision === 0) {
        if (current) {
          return { kind: 'conflict', namespace, expectedRevision: 0, latest: current };
        }
        const created = await this.createInTransaction(request.document);
        if (created.kind !== 'created') {
          return { kind: 'conflict', namespace, expectedRevision: 0, latest: created.document };
        }
        documents.push(created.document);
        continue;
      }

      if (!current) {
        return {
          kind: 'conflict',
          namespace,
          expectedRevision: request.expectedRevision,
          latest: null,
        };
      }
      if (current.revision !== request.expectedRevision) {
        return {
          kind: 'conflict',
          namespace,
          expectedRevision: request.expectedRevision,
          latest: current,
        };
      }
      if (!request.write) {
        documents.push(current);
        continue;
      }

      const updated = await this.compareAndSwapInTransaction(
        request.document,
        request.expectedRevision,
      );
      if (updated.kind === 'updated') {
        documents.push(updated.document);
        continue;
      }
      return {
        kind: 'conflict',
        namespace,
        expectedRevision: request.expectedRevision,
        latest: updated.kind === 'conflict' ? updated.latest : null,
      };
    }
    return { kind: 'reset', documents };
  }
}
