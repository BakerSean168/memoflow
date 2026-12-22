import { toResultErrorException } from '@memoflow/transport-contracts/result';
import { decodeIsoInstant, encodeIsoInstant } from '@memoflow/time';
import { withRoutineWriteTransaction } from './powersync-write-transaction';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { RoutinePreferencesStore } from '../../domain/ports';
import { RoutinePreferences } from '../../domain/routine';

interface RoutinePreferencesPowerSyncRow {
  id: string;
  identity_id: string;
  global_enabled: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export class PowerSyncRoutinePreferencesStore implements RoutinePreferencesStore {
  constructor(private readonly db: IElectronDatabaseTransaction) {}

  async find(input: { readonly identityId: string }): Promise<RoutinePreferences | null> {
    const row = await this.db.getOptional<RoutinePreferencesPowerSyncRow>(
      `SELECT id, identity_id, global_enabled, version, created_at, updated_at
       FROM routine_preferences
       WHERE identity_id = ?
       LIMIT 1`,
      [input.identityId],
    );
    return row
      ? RoutinePreferences.load({
          id: row.id,
          identityId: row.identity_id,
          globalEnabled: row.global_enabled === 1,
          version: row.version,
          createdAt: new Date(decodeIsoInstant(row.created_at)),
          updatedAt: new Date(decodeIsoInstant(row.updated_at)),
        })
      : null;
  }

  async create(input: { readonly preferences: RoutinePreferences }): Promise<void> {
    const state = input.preferences.snapshot();
    await this.db.execute(
      `INSERT INTO routine_preferences (
        id, identity_id, global_enabled, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        state.id,
        state.identityId,
        state.globalEnabled ? 1 : 0,
        state.version,
        encodeIsoInstant(state.createdAt),
        encodeIsoInstant(state.updatedAt),
      ],
    );
  }

  async update(input: {
    readonly preferences: RoutinePreferences;
    readonly expectedVersion: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const state = input.preferences.snapshot();
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_preferences WHERE identity_id = ? AND version = ?`,
        [state.identityId, input.expectedVersion],
      );
      if (count !== 1) {
        throw toResultErrorException(
          { code: 'CONFLICT', message: 'Routine preferences version conflict' },
          409,
        );
      }
      await tx.execute(
        `UPDATE routine_preferences
       SET global_enabled = ?, version = ?, updated_at = ?
       WHERE identity_id = ? AND version = ?`,
        [
          state.globalEnabled ? 1 : 0,
          state.version,
          state.updatedAt.toISOString(),
          state.identityId,
          input.expectedVersion,
        ],
      );
    });
  }
}
