import {
  reduceRoutineLocalResolution,
  type RoutineLocalResolutionFact,
} from '../../domain/routine/local-resolution';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import type { EnsureRoutineOccurrenceInput } from '../../domain/ports';
import { decodeIsoInstant, encodeIsoInstant, encodeNullableIsoInstant } from '@memoflow/time';
import { withRoutineWriteTransaction } from './powersync-write-transaction';

export interface RoutineLocalPartition {
  identityId: string;
  deviceId: string;
  routineId: string;
}

export interface RoutineLocalRuntimeState {
  scheduleRevision: string;
  authorityEpoch: string;
  cursor: unknown;
  accumulatedState: unknown;
  cutoverMarker: unknown;
  notificationRecoveryCursor: string | null;
  projectionRecoveryCursor: string | null;
}

/** Dormant storage seam. Callers enqueue requested on the supplied transaction. */
export class PowerSyncRoutineLocalStore {
  constructor(private readonly db: IElectronDatabaseTransaction) {}

  write<T>(
    body: (store: PowerSyncRoutineLocalStore, tx: IElectronDatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return withRoutineWriteTransaction(this.db, (tx) =>
      body(new PowerSyncRoutineLocalStore(tx), tx),
    );
  }

  async ensureOpen(
    input: EnsureRoutineOccurrenceInput & {
      deviceId: string;
      scheduleRevision: string;
      authorityEpoch: string;
      origin: string;
    },
  ): Promise<string> {
    return this.write((store) => store.ensureOpenOnTransaction(input));
  }

  private async ensureOpenOnTransaction(
    input: EnsureRoutineOccurrenceInput & {
      deviceId: string;
      scheduleRevision: string;
      authorityEpoch: string;
      origin: string;
    },
  ): Promise<string> {
    const id = derivePrefixedId('RoutineLocalOccurrence', [
      input.identityId,
      input.routineId,
      input.occurrenceKey,
      input.scheduleRevision,
      String(Number(input.scheduledFor ?? input.becameDueAt)),
    ]);
    const existing = await this.db.getOptional<{ device_id: string }>(
      'SELECT device_id FROM routine_local_occurrences WHERE id = ?',
      [id],
    );
    if (existing && existing.device_id !== input.deviceId)
      throw new Error('Routine local device partition mismatch');
    const timestamp = encodeIsoInstant(input.becameDueAt);
    await this.db.execute(
      `INSERT OR IGNORE INTO routine_local_occurrences
       (id, identity_id, device_id, routine_id, occurrence_key, scheduled_for, source_revision,
        trigger_kind, became_due_at, resolution_state, schedule_revision, authority_epoch,
        origin, notification_enqueue_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        input.identityId,
        input.deviceId,
        input.routineId,
        input.occurrenceKey,
        encodeNullableIsoInstant(input.scheduledFor),
        input.sourceRevision == null ? null : String(input.sourceRevision),
        input.triggerKind,
        timestamp,
        input.scheduleRevision,
        input.authorityEpoch,
        input.origin,
        timestamp,
        timestamp,
      ],
    );
    await this.projectPersistedInteractionsOnTransaction(input, input.occurrenceKey);
    return id;
  }

  /** Dormant replay boundary: read persisted facts and project in the same transaction. */
  async projectPersistedInteractions(
    partition: RoutineLocalPartition,
    occurrenceKey: string,
  ): Promise<void> {
    await this.write((store) =>
      store.projectPersistedInteractionsOnTransaction(partition, occurrenceKey),
    );
  }

  /** Read after folding synchronized facts atomically; this does not start execution. */
  async readResolution(partition: RoutineLocalPartition, occurrenceKey: string) {
    return this.write(async (store, tx) => {
      await store.projectPersistedInteractionsOnTransaction(partition, occurrenceKey);
      return tx.getOptional<{ resolution_state: string; resolved_at: string | null }>(
        `SELECT resolution_state, resolved_at FROM routine_local_occurrences
          WHERE identity_id = ? AND device_id = ? AND routine_id = ? AND occurrence_key = ?`,
        [partition.identityId, partition.deviceId, partition.routineId, occurrenceKey],
      );
    });
  }

  private async projectPersistedInteractionsOnTransaction(
    partition: RoutineLocalPartition,
    occurrenceKey: string,
  ): Promise<void> {
    const rows = await this.db.getAll<{ id: string; action: string; acted_at: string }>(
      `SELECT id, action, acted_at FROM routine_interactions
          WHERE identity_id = ? AND routine_id = ? AND occurrence_key = ?
            AND action IN ('Completed', 'Skipped')`,
      [partition.identityId, partition.routineId, occurrenceKey],
    );
    await this.projectResolution(
      partition,
      occurrenceKey,
      rows.map((row) => ({
        factId: row.id,
        state: row.action === 'Completed' ? 'Satisfied' : 'Skipped',
        actedAt: decodeIsoInstant(row.acted_at),
      })),
    );
  }

  /** Rebuild from the complete validated fact set, never from arrival order. */
  async projectResolution(
    partition: RoutineLocalPartition,
    occurrenceKey: string,
    facts: readonly RoutineLocalResolutionFact[],
  ): Promise<void> {
    const winner = reduceRoutineLocalResolution(facts);
    if (!winner) return;
    const resolvedStamp = encodeIsoInstant(winner.actedAt);
    await this.db.execute(
      `UPDATE routine_local_occurrences
          SET resolution_state = ?, resolved_at = ?, updated_at = ?
        WHERE identity_id = ? AND device_id = ? AND routine_id = ? AND occurrence_key = ?`,
      [
        winner.state,
        resolvedStamp,
        resolvedStamp,
        partition.identityId,
        partition.deviceId,
        partition.routineId,
        occurrenceKey,
      ],
    );
  }

  async saveRuntime(
    partition: RoutineLocalPartition,
    state: RoutineLocalRuntimeState,
    updatedAt: string,
  ): Promise<void> {
    const id = derivePrefixedId('RoutineLocalRuntime', [
      partition.identityId,
      partition.deviceId,
      partition.routineId,
    ]);
    await this.db.execute(
      `INSERT OR REPLACE INTO routine_local_runtime_state
       (id, identity_id, device_id, routine_id, schedule_revision, authority_epoch, cursor_json,
        accumulated_state_json, cutover_marker_json, notification_recovery_cursor, projection_recovery_cursor, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        partition.identityId,
        partition.deviceId,
        partition.routineId,
        state.scheduleRevision,
        state.authorityEpoch,
        JSON.stringify(state.cursor),
        JSON.stringify(state.accumulatedState),
        JSON.stringify(state.cutoverMarker),
        state.notificationRecoveryCursor,
        state.projectionRecoveryCursor,
        updatedAt,
      ],
    );
  }

  async readRuntime(partition: RoutineLocalPartition): Promise<RoutineLocalRuntimeState | null> {
    const row = await this.db.getOptional<Record<string, string | null>>(
      `SELECT * FROM routine_local_runtime_state WHERE identity_id = ? AND device_id = ? AND routine_id = ?`,
      [partition.identityId, partition.deviceId, partition.routineId],
    );
    if (!row) return null;
    return {
      scheduleRevision: row.schedule_revision!,
      authorityEpoch: row.authority_epoch!,
      cursor: JSON.parse(row.cursor_json!),
      accumulatedState: JSON.parse(row.accumulated_state_json!),
      cutoverMarker: JSON.parse(row.cutover_marker_json!),
      notificationRecoveryCursor: row.notification_recovery_cursor,
      projectionRecoveryCursor: row.projection_recovery_cursor,
    };
  }
}
