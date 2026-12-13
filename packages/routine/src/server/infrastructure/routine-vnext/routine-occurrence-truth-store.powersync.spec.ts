import { PowerSyncRoutineLocalStore } from './routine-local-store.powersync';
import { reduceRoutineLocalResolution } from '../../domain/routine/local-resolution';
import { derivePrefixedId } from '@memoflow/utils/shared';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type {
  IElectronDatabase,
  IElectronDatabaseQueryResult,
  IElectronDatabaseTransaction,
} from '@memoflow/desktop-contracts';
import { asInstant } from '@memoflow/time';
import { createSnoozeOverride } from '../../domain/routine';
import { PowerSyncRoutineOccurrenceTruthStore } from './routine-occurrence-truth-store.powersync';

function createDb(): IElectronDatabase & { close(): void; exec(sql: string): void } {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE routine_occurrences (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      source TEXT NOT NULL,
      occurrence_key TEXT NOT NULL,
      scheduled_for TEXT,
      source_revision TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      became_due_at TEXT NOT NULL,
      resolution_state TEXT NOT NULL,
      resolved_at TEXT,
      resolution_kind TEXT,
      resolution_reason TEXT,
      attempt INTEGER NOT NULL,
      owner_token TEXT,
      claim_id TEXT,
      fencing_token INTEGER NOT NULL,
      lease_expires_at TEXT,
      last_error TEXT,
      next_retry_at TEXT,
      dead_letter_at TEXT,
      correlation_id TEXT,
      causation_id TEXT,
      history_json TEXT,
      next_occurrence_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE(identity_id, routine_id, occurrence_key)
    );
    CREATE TABLE routine_temporary_overrides (
      id TEXT,
      identity_id TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      override_json TEXT NOT NULL,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(identity_id, routine_id)
    );
    CREATE TABLE routine_interactions (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      identity_id TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      occurrence_key TEXT NOT NULL,
      action TEXT NOT NULL,
      acted_at TEXT NOT NULL,
      response_latency_ms INTEGER,
      snooze_duration_ms INTEGER,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const wrapper: IElectronDatabase = {
    async execute(sql: string, parameters: unknown[] = []): Promise<IElectronDatabaseQueryResult> {
      const info = sqlite.prepare(sql).run(...parameters);
      return { rowsAffected: info.changes };
    },
    async getAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
      return sqlite.prepare(sql).all(...parameters) as T[];
    },
    async getOptional<T>(sql: string, parameters: unknown[] = []): Promise<T | null> {
      return (sqlite.prepare(sql).get(...parameters) as T | undefined) ?? null;
    },
    async get<T>(sql: string, parameters: unknown[] = []): Promise<T> {
      const row = sqlite.prepare(sql).get(...parameters) as T | undefined;
      if (!row) throw new Error('row not found');
      return row;
    },
    async writeTransaction<T>(callback: (tx: IElectronDatabaseTransaction) => Promise<T>) {
      sqlite.exec('BEGIN');
      try {
        const result = await callback(wrapper);
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return Object.assign(wrapper, {
    close: () => sqlite.close(),
    exec: (sql: string) => sqlite.exec(sql),
  });
}

describe('PowerSyncRoutineOccurrenceTruthStore', () => {
  it('uses the same occurrence id across independent offline databases', async () => {
    const a = createDb();
    const b = createDb();
    try {
      const input = {
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: 'due-1',
        triggerKind: 'Elapsed' as const,
        becameDueAt: asInstant(1000),
      };
      const first = await new PowerSyncRoutineOccurrenceTruthStore(a).ensureOpenOccurrence(input);
      const second = await new PowerSyncRoutineOccurrenceTruthStore(b).ensureOpenOccurrence(input);
      const other = await new PowerSyncRoutineOccurrenceTruthStore(b).ensureOpenOccurrence({
        ...input,
        occurrenceKey: 'due-2',
      });
      expect(second.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);
      expect(first.id).toMatch(
        /^RoutineOccurrence_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    } finally {
      a.close();
      b.close();
    }
  });

  it('validates local-v2 definition ownership inside the write transaction', async () => {
    const db = createDb();
    try {
      db.exec('CREATE TABLE routine_definitions (id TEXT PRIMARY KEY, identity_id TEXT NOT NULL)');
      db.exec("INSERT INTO routine_definitions VALUES ('routine', 'owner')");
      const store = new PowerSyncRoutineOccurrenceTruthStore(db);
      const input = {
        idempotencyKey: 'owned-command',
        identityId: 'owner',
        routineId: 'routine',
        occurrenceKey: 'occurrence',
        action: 'Completed' as const,
        actedAt: asInstant(2000),
        metadata: {
          protocolVersion: 'local-v2',
          deviceId: 'device',
          scheduleRevision: 'revision',
          authorityEpoch: 'epoch',
          dueAt: 1000,
        },
      };
      for (const change of [{ identityId: 'other' }, { routineId: 'missing' }]) {
        await expect(store.applyInteraction({ ...input, ...change })).rejects.toThrow(
          'Routine definition is unavailable for this identity',
        );
        expect(await db.getAll('SELECT * FROM routine_interactions')).toHaveLength(0);
      }
      await expect(store.applyInteraction(input)).rejects.toThrow(
        'requires trusted persisted occurrence context',
      );
      expect(await db.getAll('SELECT * FROM routine_interactions')).toHaveLength(0);
      await store.ensureOpenOccurrence({
        identityId: input.identityId,
        routineId: input.routineId,
        occurrenceKey: input.occurrenceKey,
        triggerKind: 'ActiveUsage',
        becameDueAt: asInstant(1000),
      });
      await expect(
        store.applyInteraction({ ...input, metadata: { ...input.metadata, dueAt: 999 } }),
      ).rejects.toThrow('context does not match persisted occurrence');
      expect(await db.getAll('SELECT * FROM routine_interactions')).toHaveLength(0);
      await store.applyInteraction(input);
      expect(await db.getAll('SELECT * FROM routine_interactions')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('rejects incomplete local-v2 context before opening a transaction', async () => {
    const store = new PowerSyncRoutineOccurrenceTruthStore({
      writeTransaction: () => {
        throw new Error('unexpected transaction');
      },
    } as never);
    const metadata = {
      protocolVersion: 'local-v2',
      deviceId: 'device',
      scheduleRevision: 'revision',
      authorityEpoch: 'epoch',
      dueAt: 1000,
    };
    const input = {
      idempotencyKey: 'command',
      identityId: 'owner',
      routineId: 'routine',
      occurrenceKey: 'occurrence',
      action: 'Completed' as const,
      actedAt: asInstant(2000),
    };
    for (const protocolVersion of ['local-v1', 'local-v3', '', null, 2]) {
      await expect(
        store.applyInteraction({ ...input, metadata: { ...metadata, protocolVersion } }),
      ).rejects.toThrow('Unsupported Routine interaction protocol version');
    }
    for (const field of ['deviceId', 'scheduleRevision', 'authorityEpoch'] as const) {
      await expect(
        store.applyInteraction({ ...input, metadata: { ...metadata, [field]: undefined } }),
      ).rejects.toThrow(`requires ${field}`);
      await expect(
        store.applyInteraction({ ...input, metadata: { ...metadata, [field]: ' ' } }),
      ).rejects.toThrow(`${field} must not be empty`);
    }
    for (const dueAt of [undefined, '1000', NaN, Infinity, 9e15]) {
      await expect(
        store.applyInteraction({ ...input, metadata: { ...metadata, dueAt } }),
      ).rejects.toThrow('requires a valid dueAt');
    }
    await expect(store.applyInteraction({ ...input, metadata })).rejects.toThrow(
      'unexpected transaction',
    );
  });

  it('rejects malformed command identity and action before opening a transaction', async () => {
    const store = new PowerSyncRoutineOccurrenceTruthStore({
      writeTransaction: () => {
        throw new Error('unexpected transaction');
      },
    } as never);
    const input = {
      idempotencyKey: 'command',
      identityId: 'owner',
      routineId: 'routine',
      occurrenceKey: 'occurrence',
      action: 'Completed' as const,
      actedAt: 1,
    };
    for (const field of ['identityId', 'routineId', 'occurrenceKey'] as const) {
      await expect(store.applyInteraction({ ...input, [field]: ' ' })).rejects.toThrow(
        `${field} must not be empty`,
      );
    }
    await expect(store.applyInteraction({ ...input, action: 'Unknown' as never })).rejects.toThrow(
      'Invalid interaction action',
    );
  });

  it('rejects invalid command timestamps before opening a transaction', async () => {
    const db = {
      writeTransaction: () => {
        throw new Error('unexpected transaction');
      },
    };
    const store = new PowerSyncRoutineOccurrenceTruthStore(db as never);
    for (const actedAt of [NaN, Infinity, -Infinity, 9e15]) {
      await expect(
        store.applyInteraction({
          idempotencyKey: 'invalid-time',
          identityId: 'owner',
          routineId: 'routine',
          occurrenceKey: 'occurrence',
          action: 'Completed',
          actedAt,
        }),
      ).rejects.toThrow('Routine interaction requires a valid actedAt');
    }
  });

  it('round-trips one durable occurrence and applies Completed interaction exactly once', async () => {
    const db = createDb();
    try {
      const store = new PowerSyncRoutineOccurrenceTruthStore(db);
      const dueAt = asInstant(Date.parse('2026-09-17T08:00:00.000Z'));
      const first = await store.ensureOpenOccurrence({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: 'routine:routine-1:active-usage:3',
        triggerKind: 'ActiveUsage',
        becameDueAt: dueAt,
        sourceRevision: 7,
      });
      const replayedDue = await store.ensureOpenOccurrence({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: first.occurrenceKey,
        triggerKind: 'ActiveUsage',
        becameDueAt: dueAt,
        sourceRevision: 7,
      });

      expect(replayedDue.id).toBe(first.id);
      expect(replayedDue).toMatchObject({
        triggerKind: 'ActiveUsage',
        resolutionState: 'Open',
        sourceRevision: '7',
      });

      const completed = await store.applyInteraction({
        idempotencyKey: `${first.occurrenceKey}:v1:complete`,
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: first.occurrenceKey,
        action: 'Completed',
        actedAt: asInstant(Number(dueAt) + 15_000),
        responseLatencyMs: 15_000,
        metadata: { surface: 'InterventionWindow' },
      });
      const replay = await store.applyInteraction({
        idempotencyKey: `${first.occurrenceKey}:v1:complete`,
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: first.occurrenceKey,
        action: 'Completed',
        actedAt: asInstant(Number(dueAt) + 15_000),
        responseLatencyMs: 15_000,
        metadata: { surface: 'InterventionWindow' },
      });

      expect(completed.interaction.id).toBe(
        derivePrefixedId('RoutineInteraction', [
          'identity-1',
          `${first.occurrenceKey}:v1:complete`,
        ]),
      );
      expect(completed.replayed).toBe(false);
      expect(completed.occurrence).toMatchObject({
        resolutionState: 'Satisfied',
        resolutionKind: 'ExplicitComplete',
      });
      expect(replay.replayed).toBe(true);
      expect(replay.interaction.id).toBe(completed.interaction.id);
      // Retry after a post-commit failure recomputes actedAt/latency/metadata;
      // replay identity is the stable business input, and the original fact
      // (with its first stamps) is returned instead of a permanent conflict.
      const retried = await store.applyInteraction({
        idempotencyKey: `${first.occurrenceKey}:v1:complete`,
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: first.occurrenceKey,
        action: 'Completed',
        actedAt: asInstant(Number(dueAt) + 90_000),
        responseLatencyMs: 90_000,
        metadata: { surface: 'Notification', actionKey: 'complete' },
      });
      expect(retried.replayed).toBe(true);
      expect(retried.interaction.id).toBe(completed.interaction.id);
      expect(Number(retried.interaction.actedAt)).toBe(Number(dueAt) + 15_000);
      expect(retried.interaction.responseLatencyMs).toBe(15_000);
      // A genuinely different command under the same key still conflicts.
      await expect(
        store.applyInteraction({
          idempotencyKey: `${first.occurrenceKey}:v1:complete`,
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: first.occurrenceKey,
          action: 'Skipped',
          actedAt: asInstant(Number(dueAt) + 15_000),
        }),
      ).rejects.toThrow('was reused for a different command');

      expect(
        await store.listInteractions({
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: first.occurrenceKey,
        }),
      ).toHaveLength(1);

      // New adapter instance proves this is durable truth, not runtime memory.
      const afterRestart = new PowerSyncRoutineOccurrenceTruthStore(db);
      await expect(
        afterRestart.findOccurrence({
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: first.occurrenceKey,
        }),
      ).resolves.toMatchObject({ resolutionState: 'Satisfied' });
    } finally {
      db.close();
    }
  });

  it('keeps Snoozed as an interaction while occurrence remains Open', async () => {
    const db = createDb();
    try {
      const store = new PowerSyncRoutineOccurrenceTruthStore(db);
      const dueAt = asInstant(1_000);
      const occurrence = await store.ensureOpenOccurrence({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: 'routine:routine-1:elapsed:rev-2',
        triggerKind: 'Elapsed',
        becameDueAt: dueAt,
      });
      const firstOverride = createSnoozeOverride({
        now: 2_000,
        durationMs: 300_000,
        reason: 'user snooze',
      });
      const commandId = `${occurrence.occurrenceKey}:v1:snooze:300000`;
      const snoozed = await store.applyInteraction({
        idempotencyKey: commandId,
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Snoozed',
        actedAt: asInstant(2_000),
        snoozeDurationMs: 300_000,
        temporaryOverride: firstOverride,
      });
      const replayed = await store.applyInteraction({
        idempotencyKey: commandId,
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Snoozed',
        actedAt: asInstant(7_000),
        snoozeDurationMs: 300_000,
        temporaryOverride: createSnoozeOverride({
          now: 7_000,
          durationMs: 300_000,
          reason: 'retry must not extend snooze',
        }),
      });
      const persistedOverride = await db.get<{
        id: string;
        override_json: string;
        version: number;
      }>(
        `SELECT id, override_json, version FROM routine_temporary_overrides
          WHERE identity_id = ? AND routine_id = ?`,
        ['identity-1', 'routine-1'],
      );

      expect(snoozed.occurrence.resolutionState).toBe('Open');
      expect(snoozed.interaction.snoozeDurationMs).toBe(300_000);
      expect(replayed.replayed).toBe(true);
      expect(replayed.interaction.id).toBe(snoozed.interaction.id);
      expect(persistedOverride.id).toBe('identity-1:routine-1');
      expect(JSON.parse(persistedOverride.override_json)).toMatchObject({ snoozeUntil: 302_000 });
      expect(persistedOverride.version).toBe(1);
      expect(
        await store.listInteractions({
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: occurrence.occurrenceKey,
        }),
      ).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('persists product-max 30-day snooze and response durations', async () => {
    const db = createDb();
    try {
      const store = new PowerSyncRoutineOccurrenceTruthStore(db);
      const dueAt = asInstant(1_000);
      const occurrence = await store.ensureOpenOccurrence({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: 'routine:routine-1:elapsed:long-duration',
        triggerKind: 'Elapsed',
        becameDueAt: dueAt,
      });
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;
      const snoozedAt = dueAt + 1_000;
      await store.applyInteraction({
        idempotencyKey: 'snooze-30-days',
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Snoozed',
        actedAt: snoozedAt,
        snoozeDurationMs: thirtyDaysMs,
        temporaryOverride: createSnoozeOverride({
          now: snoozedAt,
          durationMs: thirtyDaysMs,
          reason: '30 day snooze',
        }),
      });
      const completedAt = snoozedAt + thirtyDaysMs;
      await store.applyInteraction({
        idempotencyKey: 'complete-after-30-days',
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Completed',
        actedAt: completedAt,
        responseLatencyMs: thirtyDaysMs,
      });

      const interactions = await store.listInteractions({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: occurrence.occurrenceKey,
      });
      expect(interactions).toHaveLength(2);
      expect(interactions[0]).toMatchObject({ action: 'Snoozed', snoozeDurationMs: thirtyDaysMs });
      expect(interactions[1]).toMatchObject({
        action: 'Completed',
        responseLatencyMs: thirtyDaysMs,
      });
      expect(
        await db.getAll<{ response_latency_ms: number; snooze_duration_ms: number }>(
          `SELECT response_latency_ms, snooze_duration_ms FROM routine_interactions
            ORDER BY acted_at`,
        ),
      ).toEqual([
        { response_latency_ms: null, snooze_duration_ms: thirtyDaysMs },
        { response_latency_ms: thirtyDaysMs, snooze_duration_ms: null },
      ]);
    } finally {
      db.close();
    }
  });

  it('rolls back the snooze override when the interaction insert fails', async () => {
    const db = createDb();
    try {
      const store = new PowerSyncRoutineOccurrenceTruthStore(db);
      const occurrence = await store.ensureOpenOccurrence({
        identityId: 'identity-1',
        routineId: 'routine-1',
        occurrenceKey: 'routine:routine-1:active-usage:rollback',
        triggerKind: 'ActiveUsage',
        becameDueAt: asInstant(1_000),
      });
      db.exec(`
        CREATE TRIGGER force_routine_interaction_failure
        BEFORE INSERT ON routine_interactions
        BEGIN
          SELECT RAISE(ABORT, 'forced interaction failure');
        END;
      `);

      await expect(
        store.applyInteraction({
          idempotencyKey: `${occurrence.occurrenceKey}:v1:snooze:300000`,
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: occurrence.occurrenceKey,
          action: 'Snoozed',
          actedAt: asInstant(2_000),
          snoozeDurationMs: 300_000,
          temporaryOverride: createSnoozeOverride({
            now: 2_000,
            durationMs: 300_000,
            reason: 'atomic rollback',
          }),
        }),
      ).rejects.toThrow(/forced interaction failure/);

      expect(
        await db.getOptional(
          `SELECT override_json FROM routine_temporary_overrides
          WHERE identity_id = ? AND routine_id = ?`,
          ['identity-1', 'routine-1'],
        ),
      ).toBeNull();
      expect(
        await store.listInteractions({
          identityId: 'identity-1',
          routineId: 'routine-1',
          occurrenceKey: occurrence.occurrenceKey,
        }),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
  it.each(['Satisfied', 'Skipped'] as const)(
    'rejects a new live snooze after %s without changing owner facts',
    async (state) => {
      const db = createDb();
      try {
        const store = new PowerSyncRoutineOccurrenceTruthStore(db);
        const owner = { identityId: 'identity-1', routineId: 'routine-1', occurrenceKey: 'occ-1' };
        await store.ensureOpenOccurrence({ ...owner, triggerKind: 'Elapsed', becameDueAt: 1_000 });
        const snooze = {
          ...owner,
          idempotencyKey: 'snooze-1',
          action: 'Snoozed' as const,
          actedAt: 2_000,
          snoozeDurationMs: 60_000,
          temporaryOverride: createSnoozeOverride({
            now: 2_000,
            durationMs: 60_000,
            reason: 'notification-snooze',
          }),
          requireOpenOccurrence: true,
        };
        await store.applyInteraction(snooze);
        await store.resolveOccurrence({
          ...owner,
          state,
          resolutionKind: state === 'Satisfied' ? 'ExplicitComplete' : 'UserSkipped',
          resolvedAt: 3_000,
        });
        await expect(
          store.applyInteraction({ ...snooze, idempotencyKey: 'stale-clock' }),
        ).rejects.toThrow('already resolved');
        expect(await store.listInteractions(owner)).toHaveLength(1);
        expect((await store.applyInteraction(snooze)).replayed).toBe(true);
        const override = await db.get<{ override_json: string; version: number }>(
          'SELECT override_json, version FROM routine_temporary_overrides',
        );
        expect(JSON.parse(override.override_json).snoozeUntil).toBe(62_000);
        expect(override.version).toBe(1);
        // Portability restores historical interactions after terminal facts.
        await expect(
          store.applyInteraction({
            ...snooze,
            idempotencyKey: 'historical',
            requireOpenOccurrence: false,
          }),
        ).resolves.toMatchObject({ replayed: false });
      } finally {
        db.close();
      }
    },
  );
});

describe('local-v2 immutable terminal reduction', () => {
  it('converges under reordering and replay without mutating history', () => {
    const facts = [
      { factId: 'skip', state: 'Skipped' as const, actedAt: 1 },
      { factId: 'late', state: 'Satisfied' as const, actedAt: 30 },
      { factId: 'b', state: 'Satisfied' as const, actedAt: 20 },
      { factId: 'a', state: 'Satisfied' as const, actedAt: 20 },
      { factId: 'expired', state: 'Expired' as const, actedAt: 0 },
    ];
    const before = JSON.stringify(facts);
    for (let offset = 0; offset < facts.length; offset++) {
      const reordered = [...facts.slice(offset), ...facts.slice(0, offset)];
      expect(reduceRoutineLocalResolution([...reordered, ...reordered].reverse())).toEqual(
        facts[3],
      );
    }
    expect(JSON.stringify(facts)).toBe(before);
    expect(reduceRoutineLocalResolution([])).toBeNull();
  });
});

describe('local-v2 persisted terminal projection', () => {
  it('folds existing completion facts when materializing a local occurrence', async () => {
    const db = createDb();
    try {
      db.exec(`CREATE TABLE routine_local_occurrences (
        id TEXT PRIMARY KEY, identity_id TEXT, device_id TEXT, routine_id TEXT,
        occurrence_key TEXT, scheduled_for TEXT, source_revision TEXT, trigger_kind TEXT,
        became_due_at TEXT, resolution_state TEXT, schedule_revision TEXT, authority_epoch TEXT,
        origin TEXT, notification_enqueue_state TEXT, created_at TEXT, updated_at TEXT,
        resolved_at TEXT
      );
      INSERT INTO routine_interactions
        (id, idempotency_key, identity_id, routine_id, occurrence_key, action, acted_at, created_at)
        VALUES ('fact', 'command', 'identity', 'routine', 'key', 'Completed',
          '1970-01-01T00:00:02.000Z', '1970-01-01T00:00:02.000Z');`);
      const store = new PowerSyncRoutineLocalStore(db);
      const input = {
        identityId: 'identity',
        deviceId: 'device',
        routineId: 'routine',
        occurrenceKey: 'key',
        triggerKind: 'Elapsed' as const,
        becameDueAt: asInstant(1000),
        scheduleRevision: 'revision',
        authorityEpoch: 'epoch',
        origin: 'local',
      };
      const firstId = await store.ensureOpen(input);
      for (const changed of [
        { ...input, scheduleRevision: 'another-revision' },
        { ...input, scheduledFor: asInstant(2000) },
        { ...input, becameDueAt: asInstant(2000) },
      ]) {
        await db.execute('DELETE FROM routine_local_occurrences');
        expect(await store.ensureOpen(changed)).not.toBe(firstId);
      }
      await db.execute('DELETE FROM routine_local_occurrences');
      expect(await store.ensureOpen(input)).toBe(firstId);
      expect(await store.ensureOpen(input)).toBe(firstId);
      // Independent devices derive the same business identity, without sharing runtime rows.
      await db.execute('DELETE FROM routine_local_occurrences');
      expect(await store.ensureOpen({ ...input, deviceId: 'another-device' })).toBe(firstId);
      await db.execute('DELETE FROM routine_local_occurrences');
      expect(await store.ensureOpen(input)).toBe(firstId);
      const truth = new PowerSyncRoutineOccurrenceTruthStore(db, {
        identityId: 'identity',
        deviceId: 'device',
        routineId: 'routine',
      });
      const command = {
        idempotencyKey: 'earlier-command',
        identityId: 'identity',
        routineId: 'routine',
        occurrenceKey: 'key',
        action: 'Completed' as const,
        actedAt: asInstant(1500),
      };
      await truth.ensureOpenOccurrence({
        identityId: 'identity',
        routineId: 'routine',
        occurrenceKey: 'key',
        triggerKind: 'Elapsed',
        becameDueAt: asInstant(1000),
        sourceRevision: 1,
      });
      await truth.applyInteraction(command);
      await truth.applyInteraction(command);

      expect(
        await db.getAll('SELECT resolution_state, resolved_at FROM routine_local_occurrences'),
      ).toEqual([{ resolution_state: 'Satisfied', resolved_at: '1970-01-01T00:00:01.500Z' }]);
    } finally {
      db.close();
    }
  });

  it('converges on replay, isolates devices and rolls back a failed projection transaction', async () => {
    const db = createDb();
    try {
      db.exec(`
        CREATE TABLE routine_local_occurrences (
          identity_id TEXT, device_id TEXT, routine_id TEXT, occurrence_key TEXT,
          resolution_state TEXT, resolved_at TEXT, updated_at TEXT
        );
        INSERT INTO routine_local_occurrences VALUES
          ('identity', 'device', 'routine', 'key', 'Open', NULL, NULL),
          ('identity', 'other-device', 'routine', 'key', 'Open', NULL, NULL);
      `);
      const store = new PowerSyncRoutineLocalStore(db);
      const partition = { identityId: 'identity', deviceId: 'device', routineId: 'routine' };
      const facts = [
        { factId: 'skip', state: 'Skipped' as const, actedAt: 1000 },
        { factId: 'late', state: 'Satisfied' as const, actedAt: 3000 },
        { factId: 'early', state: 'Satisfied' as const, actedAt: 2000 },
      ];
      await expect(
        store.write(async (txStore) => {
          await txStore.projectResolution(partition, 'key', facts);
          throw new Error('abort projection');
        }),
      ).rejects.toThrow('abort projection');
      expect(
        await db.getOptional(
          "SELECT resolved_at FROM routine_local_occurrences WHERE device_id = 'device'",
        ),
      ).toEqual({ resolved_at: null });
      for (const input of [facts, [...facts].reverse(), [...facts, ...facts]]) {
        await store.write((txStore) => txStore.projectResolution(partition, 'key', input));
        expect(
          await db.getOptional(
            "SELECT resolution_state, resolved_at FROM routine_local_occurrences WHERE device_id = 'device'",
          ),
        ).toEqual({ resolution_state: 'Satisfied', resolved_at: new Date(2000).toISOString() });
      }
      // Start from Open so persisted reads cannot inherit the direct reducer result.
      await db.execute(
        "UPDATE routine_local_occurrences SET resolution_state = 'Open', resolved_at = NULL WHERE device_id = 'device'",
      );
      for (const [id, action, instant] of [
        ['skip', 'Skipped', 1000],
        ['late', 'Completed', 3000],
        ['early', 'Completed', 2000],
      ] as const) {
        await db.execute(
          `INSERT INTO routine_interactions
            (id, idempotency_key, identity_id, routine_id, occurrence_key, action, acted_at, created_at)
            VALUES (?, ?, 'identity', 'routine', 'key', ?, ?, ?)`,
          [id, id, action, new Date(instant).toISOString(), new Date(instant).toISOString()],
        );
        await store.readResolution(partition, 'key');
        expect(
          await db.getOptional(
            "SELECT resolution_state, resolved_at FROM routine_local_occurrences WHERE device_id = 'device'",
          ),
        ).toEqual({
          resolution_state: action === 'Skipped' ? 'Skipped' : 'Satisfied',
          resolved_at: new Date(instant).toISOString(),
        });
      }
      await store.readResolution(partition, 'key');
      expect(
        await db.getOptional(
          "SELECT resolution_state, resolved_at FROM routine_local_occurrences WHERE device_id = 'device'",
        ),
      ).toEqual({ resolution_state: 'Satisfied', resolved_at: new Date(2000).toISOString() });
      await store.projectResolution(partition, 'key', []);
      expect(
        await db.getOptional(
          "SELECT resolution_state FROM routine_local_occurrences WHERE device_id = 'device'",
        ),
      ).toEqual({ resolution_state: 'Satisfied' });
      expect(
        await db.getOptional(
          "SELECT resolution_state FROM routine_local_occurrences WHERE device_id = 'other-device'",
        ),
      ).toEqual({ resolution_state: 'Open' });
    } finally {
      db.close();
    }
  });
});
