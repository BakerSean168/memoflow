import {
  PowerSyncRoutineLocalStore,
  type RoutineLocalPartition,
} from './routine-local-store.powersync';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { withRoutineWriteTransaction } from './powersync-write-transaction';
import {
  ROUTINE_INTERACTION_ACTIONS,
  ROUTINE_OCCURRENCE_RESOLUTION_KINDS,
  ROUTINE_OCCURRENCE_RESOLUTION_STATES,
  ROUTINE_OCCURRENCE_TRIGGER_KINDS,
} from '@memoflow/routine-contracts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { decodeIsoInstant, encodeIsoInstant, encodeNullableIsoInstant } from '@memoflow/time';
import type {
  ApplyRoutineInteractionInput,
  EnsureRoutineOccurrenceInput,
  ResolveRoutineOccurrenceInput,
  RoutineInteractionApplyReceipt,
  RoutineInteractionFact,
  RoutineOccurrenceFact,
  RoutineOccurrenceTruthStore,
} from '../../domain/ports';

import { serializeRoutineTemporaryOverride } from './trigger-persistence-parity';

const ROUTINE_OCCURRENCE_SOURCE = 'routine';

type Db = IElectronDatabaseTransaction;

interface RoutineOccurrenceRow {
  id: string;
  identity_id: string;
  routine_id: string;
  occurrence_key: string;
  scheduled_for: string | null;
  source_revision: string | null;
  trigger_kind: string;
  became_due_at: string;
  resolution_state: string;
  resolved_at: string | null;
  resolution_kind: string | null;
  resolution_reason: string | null;
}

interface RoutineInteractionRow {
  id: string;
  idempotency_key: string;
  identity_id: string;
  routine_id: string;
  occurrence_key: string;
  action: string;
  acted_at: string;
  response_latency_ms: number | null;
  snooze_duration_ms: number | null;
  metadata_json: string | null;
}

function nonEmpty(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new TypeError(`${field} must not be empty`);
  return normalized;
}

function assertEnum<T extends string>(value: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(value))
    throw new TypeError(`Invalid ${field}: ${value}`);
  return value as T;
}

function parseInstant(value: string, field: string) {
  try {
    return decodeIsoInstant(value);
  } catch {
    throw new TypeError(`Invalid ${field}: ${value}`);
  }
}

function mapOccurrence(row: RoutineOccurrenceRow): RoutineOccurrenceFact {
  return {
    id: row.id,
    identityId: row.identity_id,
    routineId: row.routine_id,
    occurrenceKey: row.occurrence_key,
    triggerKind: assertEnum(row.trigger_kind, ROUTINE_OCCURRENCE_TRIGGER_KINDS, 'triggerKind'),
    scheduledFor:
      row.scheduled_for == null ? null : parseInstant(row.scheduled_for, 'scheduledFor'),
    becameDueAt: parseInstant(row.became_due_at, 'becameDueAt'),
    sourceRevision: row.source_revision,
    resolutionState: assertEnum(
      row.resolution_state,
      ROUTINE_OCCURRENCE_RESOLUTION_STATES,
      'resolutionState',
    ),
    resolvedAt: row.resolved_at == null ? null : parseInstant(row.resolved_at, 'resolvedAt'),
    resolutionKind:
      row.resolution_kind == null
        ? null
        : assertEnum(row.resolution_kind, ROUTINE_OCCURRENCE_RESOLUTION_KINDS, 'resolutionKind'),
    resolutionReason: row.resolution_reason,
  };
}

function mapInteraction(row: RoutineInteractionRow): RoutineInteractionFact {
  let metadata: Readonly<Record<string, unknown>> | null = null;
  if (row.metadata_json != null) {
    const parsed: unknown = JSON.parse(row.metadata_json);
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) {
      throw new TypeError('Routine interaction metadata must be an object');
    }
    metadata = parsed as Readonly<Record<string, unknown>>;
  }
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    identityId: row.identity_id,
    routineId: row.routine_id,
    occurrenceKey: row.occurrence_key,
    action: assertEnum(row.action, ROUTINE_INTERACTION_ACTIONS, 'interaction action'),
    actedAt: parseInstant(row.acted_at, 'actedAt'),
    responseLatencyMs: row.response_latency_ms,
    snoozeDurationMs: row.snooze_duration_ms,
    metadata,
  };
}

function assertInteractionReplayMatches(
  row: RoutineInteractionRow,
  input: ApplyRoutineInteractionInput,
  snoozeDurationMs: number | null,
): void {
  if (
    row.identity_id !== input.identityId ||
    row.routine_id !== input.routineId ||
    row.occurrence_key !== input.occurrenceKey ||
    row.action !== input.action ||
    ((input.action === 'Completed' || input.action === 'Skipped') &&
      (decodeIsoInstant(row.acted_at) !== Number(input.actedAt) ||
        row.response_latency_ms !== (input.responseLatencyMs ?? null) ||
        !isDeepStrictEqual(
          row.metadata_json == null ? null : JSON.parse(row.metadata_json),
          input.metadata ?? null,
        ))) ||
    row.snooze_duration_ms !== snoozeDurationMs
  ) {
    throw new Error(
      `Routine interaction idempotency key '${input.idempotencyKey}' was reused for a different command`,
    );
  }
}

async function findOccurrenceRow(
  db: Db,
  input: { identityId: string; routineId: string; occurrenceKey: string },
): Promise<RoutineOccurrenceRow | null> {
  return db.getOptional<RoutineOccurrenceRow>(
    `SELECT id, identity_id, routine_id, occurrence_key, scheduled_for, source_revision,
            trigger_kind, became_due_at, resolution_state, resolved_at,
            resolution_kind, resolution_reason
       FROM routine_occurrences
      WHERE identity_id = ? AND routine_id = ? AND occurrence_key = ?
      LIMIT 1`,
    [input.identityId, input.routineId, input.occurrenceKey],
  );
}

async function requireOccurrenceRow(
  db: Db,
  input: { identityId: string; routineId: string; occurrenceKey: string },
): Promise<RoutineOccurrenceRow> {
  const row = await findOccurrenceRow(db, input);
  if (!row)
    throw new Error(
      `Routine occurrence '${input.occurrenceKey}' was not found for owner '${input.routineId}'`,
    );
  return row;
}

async function resolveOnDb(
  db: Db,
  input: ResolveRoutineOccurrenceInput,
): Promise<{ row: RoutineOccurrenceRow; transitioned: boolean }> {
  const current = await requireOccurrenceRow(db, input);
  const state = assertEnum(
    current.resolution_state,
    ROUTINE_OCCURRENCE_RESOLUTION_STATES,
    'resolutionState',
  );
  if (state !== 'Open') {
    if (state === input.state && current.resolution_kind === input.resolutionKind)
      return { row: current, transitioned: false };
    throw new Error(`Routine occurrence '${input.occurrenceKey}' is already resolved as ${state}`);
  }
  const matching = await db.getOptional<{ id: string }>(
    `SELECT id FROM routine_occurrences
     WHERE identity_id = ? AND routine_id = ? AND occurrence_key = ?
       AND id = ? AND resolution_state = 'Open'`,
    [input.identityId, input.routineId, input.occurrenceKey, current.id],
  );
  if (!matching) {
    const raced = await requireOccurrenceRow(db, input);
    if (raced.resolution_state === input.state && raced.resolution_kind === input.resolutionKind)
      return { row: raced, transitioned: false };
    throw new Error(`Routine occurrence '${input.occurrenceKey}' resolution conflict`);
  }
  const resolvedIso = encodeIsoInstant(input.resolvedAt);
  await db.execute(
    `UPDATE routine_occurrences
        SET resolution_state = ?, resolved_at = ?, resolution_kind = ?, resolution_reason = ?, updated_at = ?
      WHERE id = ? AND identity_id = ? AND routine_id = ? AND resolution_state = 'Open'`,
    [
      input.state,
      resolvedIso,
      input.resolutionKind,
      input.reason?.trim() || null,
      resolvedIso,
      current.id,
      input.identityId,
      input.routineId,
    ],
  );
  return { row: await requireOccurrenceRow(db, input), transitioned: true };
}

function resolutionForInteraction(
  input: ApplyRoutineInteractionInput,
): Omit<ResolveRoutineOccurrenceInput, 'identityId' | 'routineId' | 'occurrenceKey'> | null {
  if (input.action === 'Completed') {
    return {
      state: 'Satisfied',
      resolutionKind: 'ExplicitComplete',
      resolvedAt: input.actedAt,
      reason: null,
    };
  }
  if (input.action === 'Skipped') {
    return {
      state: 'Skipped',
      resolutionKind: 'UserSkipped',
      resolvedAt: input.actedAt,
      reason: null,
    };
  }
  return null;
}

function normalizeOptionalNumber(
  value: number | null | undefined,
  field: string,
  positiveOnly: boolean,
): number | null {
  if (value == null) return null;
  if (!Number.isFinite(value) || (positiveOnly ? value <= 0 : value < 0)) {
    throw new TypeError(`${field} must be ${positiveOnly ? 'positive' : 'non-negative'}`);
  }
  return value;
}

/** PowerSync/local counterpart of PrismaRoutineOccurrenceTruthStore. */
export class PowerSyncRoutineOccurrenceTruthStore implements RoutineOccurrenceTruthStore {
  constructor(
    private readonly db: IElectronDatabaseTransaction,
    private readonly localPartition?: RoutineLocalPartition,
  ) {}

  private async projectLocalInteraction(
    tx: Db,
    input: ApplyRoutineInteractionInput,
  ): Promise<void> {
    if (!this.localPartition) return;
    await new PowerSyncRoutineLocalStore({
      execute: tx.execute.bind(tx),
      get: tx.get.bind(tx),
      getAll: tx.getAll.bind(tx),
      getOptional: tx.getOptional.bind(tx),
    }).projectPersistedInteractions(this.localPartition, input.occurrenceKey);
  }

  async ensureOpenOccurrence(input: EnsureRoutineOccurrenceInput): Promise<RoutineOccurrenceFact> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const identityId = nonEmpty(input.identityId, 'identityId');
      const routineId = nonEmpty(input.routineId, 'routineId');
      const occurrenceKey = nonEmpty(input.occurrenceKey, 'occurrenceKey');
      const existing = await findOccurrenceRow(tx, {
        identityId,
        routineId,
        occurrenceKey,
      });
      if (existing) {
        const fact = mapOccurrence(existing);
        if (fact.triggerKind !== input.triggerKind) {
          throw new Error(
            `Routine occurrence '${occurrenceKey}' trigger mismatch: ${fact.triggerKind} != ${input.triggerKind}`,
          );
        }
        return fact;
      }

      const idempotencyKey = buildIdempotencyKeyString({
        identityId,
        source: ROUTINE_OCCURRENCE_SOURCE,
        occurrenceKey,
      });
      const id = derivePrefixedId('RoutineOccurrence', [idempotencyKey]);
      const timestamp = encodeIsoInstant(input.becameDueAt);
      await tx.execute(
        `INSERT INTO routine_occurrences (
           id, identity_id, routine_id, source, occurrence_key, scheduled_for,
           source_revision, idempotency_key, status, trigger_kind, became_due_at,
           resolution_state, resolved_at, resolution_kind, resolution_reason,
           attempt, owner_token, claim_id, fencing_token, lease_expires_at,
           last_error, next_retry_at, dead_letter_at, correlation_id, causation_id,
           history_json, next_occurrence_at, created_at, updated_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          identityId,
          routineId,
          ROUTINE_OCCURRENCE_SOURCE,
          occurrenceKey,
          encodeNullableIsoInstant(input.scheduledFor),
          input.sourceRevision == null ? null : String(input.sourceRevision),
          idempotencyKey,
          'succeeded',
          input.triggerKind,
          timestamp,
          'Open',
          null,
          null,
          null,
          1,
          null,
          null,
          0,
          null,
          null,
          null,
          null,
          null,
          null,
          '[]',
          null,
          timestamp,
          timestamp,
          timestamp,
        ],
      );
      const inserted = await findOccurrenceRow(tx, { identityId, routineId, occurrenceKey });
      if (!inserted) throw new Error(`Routine occurrence '${occurrenceKey}' insert failed`);
      return mapOccurrence(inserted);
    });
  }

  async findOccurrence(input: {
    readonly identityId: string;
    readonly routineId: string;
    readonly occurrenceKey: string;
  }): Promise<RoutineOccurrenceFact | null> {
    const row = await findOccurrenceRow(this.db, input);
    return row ? mapOccurrence(row) : null;
  }

  async listOccurrences(input: { readonly identityId: string }): Promise<RoutineOccurrenceFact[]> {
    const rows = await this.db.getAll<RoutineOccurrenceRow>(
      `SELECT id, identity_id, routine_id, occurrence_key, scheduled_for, source_revision,
              trigger_kind, became_due_at, resolution_state, resolved_at,
              resolution_kind, resolution_reason
         FROM routine_occurrences
        WHERE identity_id = ?
        ORDER BY became_due_at ASC, id ASC`,
      [input.identityId],
    );
    return rows.map(mapOccurrence);
  }

  async resolveOccurrence(input: ResolveRoutineOccurrenceInput): Promise<RoutineOccurrenceFact> {
    return withRoutineWriteTransaction(this.db, async (tx) =>
      mapOccurrence((await resolveOnDb(tx, input)).row),
    );
  }

  async applyInteraction(
    input: ApplyRoutineInteractionInput,
  ): Promise<RoutineInteractionApplyReceipt> {
    if (
      !Number.isFinite(Number(input.actedAt)) ||
      Number.isNaN(new Date(Number(input.actedAt)).getTime())
    ) {
      throw new TypeError('Routine interaction requires a valid actedAt');
    }
    if (
      this.localPartition &&
      (this.localPartition.identityId !== input.identityId ||
        this.localPartition.routineId !== input.routineId)
    ) {
      throw new Error('Routine local interaction partition mismatch');
    }
    assertEnum(input.action, ROUTINE_INTERACTION_ACTIONS, 'interaction action');
    nonEmpty(input.identityId, 'identityId');
    nonEmpty(input.routineId, 'routineId');
    nonEmpty(input.occurrenceKey, 'occurrenceKey');
    const idempotencyKey = nonEmpty(input.idempotencyKey, 'idempotencyKey');
    if (
      input.metadata?.protocolVersion !== undefined &&
      input.metadata.protocolVersion !== 'local-v2'
    ) {
      throw new TypeError('Unsupported Routine interaction protocol version');
    }
    if (input.metadata?.protocolVersion === 'local-v2') {
      for (const field of ['deviceId', 'scheduleRevision', 'authorityEpoch']) {
        const value = input.metadata[field];
        if (typeof value !== 'string')
          throw new TypeError(`Routine local interaction requires ${field}`);
        nonEmpty(value, field);
      }
      const dueAt = input.metadata.dueAt;
      if (
        typeof dueAt !== 'number' ||
        !Number.isFinite(dueAt) ||
        Number.isNaN(new Date(dueAt).getTime())
      ) {
        throw new TypeError('Routine local interaction requires a valid dueAt');
      }
    }
    const responseLatencyMs = normalizeOptionalNumber(
      input.responseLatencyMs,
      'responseLatencyMs',
      false,
    );
    const snoozeDurationMs = normalizeOptionalNumber(
      input.snoozeDurationMs,
      'snoozeDurationMs',
      true,
    );
    const temporaryOverride = input.temporaryOverride ?? null;
    if (input.action === 'Snoozed' && snoozeDurationMs == null)
      throw new TypeError('Snoozed interaction requires snoozeDurationMs');
    if (input.action === 'Snoozed' && temporaryOverride == null)
      throw new TypeError('Snoozed interaction requires temporaryOverride');
    if (input.action !== 'Snoozed' && (snoozeDurationMs != null || temporaryOverride != null)) {
      throw new TypeError('Snooze state is only valid for Snoozed interaction');
    }
    if (
      temporaryOverride != null &&
      Number(temporaryOverride.snoozeUntil) !== Number(input.actedAt) + snoozeDurationMs!
    ) {
      throw new TypeError('Snoozed temporaryOverride must match actedAt + snoozeDurationMs');
    }
    const temporaryOverrideJson = serializeRoutineTemporaryOverride(temporaryOverride);

    return withRoutineWriteTransaction(this.db, async (tx) => {
      if (input.metadata?.protocolVersion === 'local-v2') {
        const definition = await tx.getOptional<{ id: string }>(
          'SELECT id FROM routine_definitions WHERE id = ? AND identity_id = ? LIMIT 1',
          [input.routineId, input.identityId],
        );
        if (!definition) throw new Error('Routine definition is unavailable for this identity');
        const context = await findOccurrenceRow(tx, input);
        if (!context) {
          throw new Error(
            'Routine local interaction requires trusted persisted occurrence context',
          );
        }
        if (decodeIsoInstant(context.became_due_at) !== input.metadata.dueAt) {
          throw new Error('Routine local interaction context does not match persisted occurrence');
        }
      }
      const replay = await tx.getOptional<RoutineInteractionRow>(
        `SELECT id, idempotency_key, identity_id, routine_id, occurrence_key, action,
                acted_at, response_latency_ms, snooze_duration_ms, metadata_json
           FROM routine_interactions WHERE idempotency_key = ? LIMIT 1`,
        [idempotencyKey],
      );
      if (replay) {
        assertInteractionReplayMatches(replay, input, snoozeDurationMs);
        await this.projectLocalInteraction(tx, input);
        const occurrence = await requireOccurrenceRow(tx, input);
        return {
          interaction: mapInteraction(replay),
          occurrence: mapOccurrence(occurrence),
          replayed: true,
          occurrenceTransitioned: false,
        };
      }

      let occurrence = await requireOccurrenceRow(tx, input);
      if (input.requireOpenOccurrence && occurrence.resolution_state !== 'Open') {
        throw new Error(
          `Routine occurrence '${input.occurrenceKey}' is already resolved as ${occurrence.resolution_state}`,
        );
      }
      const resolution = resolutionForInteraction(input);
      let occurrenceTransitioned = false;
      if (resolution) {
        const resolved = await resolveOnDb(tx, { ...input, ...resolution });
        occurrence = resolved.row;
        occurrenceTransitioned = resolved.transitioned;
      }
      if (temporaryOverrideJson != null) {
        const existingOverride = await tx.getOptional<{ version: number }>(
          `SELECT version FROM routine_temporary_overrides
            WHERE identity_id = ? AND routine_id = ? LIMIT 1`,
          [input.identityId, input.routineId],
        );
        const timestamp = encodeIsoInstant(input.actedAt);
        if (existingOverride) {
          const { count } = await tx.get<{ count: number }>(
            `SELECT COUNT(*) AS count FROM routine_temporary_overrides WHERE identity_id = ? AND routine_id = ?`,
            [input.identityId, input.routineId],
          );
          if (count !== 1) throw new Error(`Routine override '${input.routineId}' update failed`);
          await tx.execute(
            `UPDATE routine_temporary_overrides
                SET override_json = ?, version = version + 1, updated_at = ?
              WHERE identity_id = ? AND routine_id = ?`,
            [temporaryOverrideJson, timestamp, input.identityId, input.routineId],
          );
        } else {
          await tx.execute(
            `INSERT INTO routine_temporary_overrides
              (identity_id, routine_id, override_json, version, created_at, updated_at, id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              input.identityId,
              input.routineId,
              temporaryOverrideJson,
              1,
              timestamp,
              timestamp,
              `RoutineOverride_${randomUUID()}`,
            ],
          );
          const inserted = await tx.getOptional<{ routine_id: string }>(
            'SELECT routine_id FROM routine_temporary_overrides WHERE identity_id = ? AND routine_id = ? LIMIT 1',
            [input.identityId, input.routineId],
          );
          if (!inserted) throw new Error(`Routine override '${input.routineId}' insert failed`);
        }
      }

      const id = derivePrefixedId('RoutineInteraction', [input.identityId, idempotencyKey]);
      const actedAtIso = encodeIsoInstant(input.actedAt);
      await tx.execute(
        `INSERT INTO routine_interactions (
           id, idempotency_key, identity_id, routine_id, occurrence_key, action,
           acted_at, response_latency_ms, snooze_duration_ms, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          idempotencyKey,
          input.identityId,
          input.routineId,
          input.occurrenceKey,
          input.action,
          actedAtIso,
          responseLatencyMs,
          snoozeDurationMs,
          input.metadata == null ? null : JSON.stringify(input.metadata),
          actedAtIso,
        ],
      );
      const interaction = await tx.getOptional<RoutineInteractionRow>(
        `SELECT id, idempotency_key, identity_id, routine_id, occurrence_key, action,
                acted_at, response_latency_ms, snooze_duration_ms, metadata_json
           FROM routine_interactions WHERE id = ?`,
        [id],
      );
      if (!interaction) throw new Error(`Routine interaction '${idempotencyKey}' insert failed`);
      await this.projectLocalInteraction(tx, input);
      return {
        interaction: mapInteraction(interaction),
        occurrence: mapOccurrence(occurrence),
        replayed: false,
        occurrenceTransitioned,
      };
    });
  }

  async listInteractions(input: {
    readonly identityId: string;
    readonly routineId: string;
    readonly occurrenceKey: string;
  }): Promise<RoutineInteractionFact[]> {
    const rows = await this.db.getAll<RoutineInteractionRow>(
      `SELECT id, idempotency_key, identity_id, routine_id, occurrence_key, action,
              acted_at, response_latency_ms, snooze_duration_ms, metadata_json
         FROM routine_interactions
        WHERE identity_id = ? AND routine_id = ? AND occurrence_key = ?
        ORDER BY acted_at ASC, id ASC`,
      [input.identityId, input.routineId, input.occurrenceKey],
    );
    return rows.map(mapInteraction);
  }

  async listInteractionsForIdentity(input: {
    readonly identityId: string;
  }): Promise<RoutineInteractionFact[]> {
    const rows = await this.db.getAll<RoutineInteractionRow>(
      `SELECT id, idempotency_key, identity_id, routine_id, occurrence_key, action,
              acted_at, response_latency_ms, snooze_duration_ms, metadata_json
         FROM routine_interactions
        WHERE identity_id = ?
        ORDER BY acted_at ASC, id ASC`,
      [input.identityId],
    );
    return rows.map(mapInteraction);
  }
}
