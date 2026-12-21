import { executeRowVersionGuardedCrudOperation } from './row-version-guard.js';
import { executeCrudBatch, PowerSyncTransactionRejectedError } from './crud-executor.js';
import { PowerSyncPermanentUploadError } from './permanent-upload-error.js';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { asInstant, encodeIsoInstant } from '@memoflow/time';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import {
  PowerSyncRoutineOccurrenceTruthStore,
  computeDurableElapsedNextOccurrence,
  createElapsedTrigger,
} from '@memoflow/routine/server';
import { executeRoutineCompoundCrudOperation } from './routine-compound-crud-executor.js';

function delegate() {
  return {
    createMany: vi.fn(async () => ({ count: 1 })),
    findFirst: vi.fn<() => Promise<Record<string, unknown> | null>>(async () => null),
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
}

function occurrenceDelegate(
  status: string | null,
  identityId = 'identity-1',
  resolutionState = 'Open',
  resolvedAt: string | null = null,
) {
  return {
    findFirst: vi.fn(async () =>
      status == null ? null : { idempotencyKey: 'identity-1: routine occurrence key' },
    ),
    findUnique: vi.fn(async () =>
      status == null
        ? null
        : {
            id: 'canonical-occurrence',
            identityId,
            routineId: 'routine-1',
            occurrenceKey: 'routine:r1:wallclock:123',
            status,
            triggerKind: 'WallClock',
            resolutionState,
            resolvedAt,
            resolutionKind: resolutionState === 'Satisfied' ? 'ExplicitComplete' : null,
            becameDueAt: '2026-09-16T00:00:00.000Z',
            scheduledFor: '2026-09-16T00:00:00.000Z',
          },
    ),
    upsert: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
}

describe('Routine compound-key PowerSync CRUD executor', () => {
  it('creates membership by the canonical composite key and normalizes booleans', async () => {
    const routineProfileMembership = delegate();
    await executeRowVersionGuardedCrudOperation({ routineProfileMembership }, 'identity-1', {
      op: 'PUT',
      type: 'routine_profile_memberships',
      id: 'local-row-id',
      data: {
        identity_id: 'spoofed-identity',
        profile_id: 'work',
        routine_id: 'routine-1',
        enabled: 1,
        version: 1,
        created_at: '2026-09-16T00:00:00.000Z',
        updated_at: '2026-09-16T00:00:00.000Z',
      },
    });

    expect(routineProfileMembership.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: {
        identityId: 'identity-1',
        profileId: 'work',
        routineId: 'routine-1',
        enabled: true,
        version: 1,
        createdAt: '2026-09-16T00:00:00.000Z',
        updatedAt: '2026-09-16T00:00:00.000Z',
      },
    });
  });

  it('uses tracked previous keys for membership PATCH/DELETE and rejects key mutation', async () => {
    const routineProfileMembership = delegate();
    const db = { routineProfileMembership };
    const old = { profile_id: 'work', routine_id: 'routine-1', version: 1 };

    await executeRowVersionGuardedCrudOperation(db, 'identity-1', {
      op: 'PATCH',
      type: 'routine_profile_memberships',
      id: 'local-row-id',
      old,
      data: { enabled: 0, version: 2, updated_at: '2026-09-16T01:00:00.000Z' },
    });
    expect(routineProfileMembership.updateMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', profileId: 'work', routineId: 'routine-1', version: 1 },
      data: expect.objectContaining({ enabled: false }),
    });

    await executeRowVersionGuardedCrudOperation(db, 'identity-1', {
      op: 'DELETE',
      type: 'routine_profile_memberships',
      id: 'local-row-id',
      old,
    });
    expect(routineProfileMembership.deleteMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', profileId: 'work', routineId: 'routine-1', version: 1 },
    });

    await expect(
      executeRowVersionGuardedCrudOperation(db, 'identity-1', {
        op: 'PATCH',
        type: 'routine_profile_memberships',
        id: 'local-row-id',
        old,
        data: { profile_id: 'gaming' },
      }),
    ).rejects.toThrow('cannot mutate profileId');
  });

  it('uses the composite identity for temporary override writes and deletes', async () => {
    const routineTemporaryOverride = delegate();
    const db = { routineTemporaryOverride };

    await executeRowVersionGuardedCrudOperation(db, 'identity-1', {
      op: 'PUT',
      type: 'routine_temporary_overrides',
      id: 'local-row-id',
      data: {
        routine_id: 'routine-1',
        version: 1,
        override_json: '{"reason":"meeting"}',
        created_at: '2026-09-16T00:00:00.000Z',
        updated_at: '2026-09-16T00:00:00.000Z',
      },
    });
    expect(routineTemporaryOverride.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: expect.objectContaining({
        identityId: 'identity-1',
        routineId: 'routine-1',
        version: 1,
      }),
    });

    await executeRowVersionGuardedCrudOperation(db, 'identity-1', {
      op: 'DELETE',
      type: 'routine_temporary_overrides',
      id: 'local-row-id',
      old: { routine_id: 'routine-1', version: 1 },
    });
    expect(routineTemporaryOverride.deleteMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', routineId: 'routine-1', version: 1 },
    });
  });

  it('fails closed when a compound-key delete lacks tracked previous values', async () => {
    await expect(
      executeRowVersionGuardedCrudOperation(
        { routineProfileMembership: delegate() },
        'identity-1',
        {
          op: 'DELETE',
          type: 'routine_profile_memberships',
          id: 'local-row-id',
        },
      ),
    ).rejects.toThrow('requires profileId');
  });

  it.each([
    {
      type: 'routine_profile_memberships',
      model: 'routineProfileMembership',
      key: { profile_id: 'p', routine_id: 'r' },
      patch: { enabled: 0 },
    },
    {
      type: 'routine_temporary_overrides',
      model: 'routineTemporaryOverride',
      key: { routine_id: 'r' },
      patch: { override_json: '{}' },
    },
  ])(
    'reports a recoverable conflict for each stale $type operation',
    async ({ type, model, key, patch }) => {
      const store = delegate();
      store.createMany.mockResolvedValue({ count: 0 });
      store.updateMany.mockResolvedValue({ count: 0 });
      store.deleteMany.mockResolvedValue({ count: 0 });
      store.findFirst.mockResolvedValue({ version: 3 });
      const db = { [model]: store };
      const base = { type, id: 'transport-id' };
      for (const op of ['PUT', 'PATCH', 'DELETE'] as const) {
        const write =
          op === 'PUT'
            ? { data: { ...key, ...patch, version: 1 } }
            : {
                old: { ...key, version: 1 },
                ...(op === 'PATCH' ? { data: { ...patch, version: 2 } } : {}),
              };
        await expect(
          executeRowVersionGuardedCrudOperation(db, 'owner', { ...base, ...write, op }),
        ).rejects.toMatchObject({
          code: 'row_version_conflict',
          rowId: base.id,
          table: type,
          operation: op,
          reason: 'stale_version',
          incomingVersion: op === 'PATCH' ? 2 : 1,
          currentVersion: 3,
        });
      }
      expect(store.updateMany).toHaveBeenCalledTimes(1);
      expect(store.updateMany).toHaveBeenCalledWith({
        where: {
          identityId: 'owner',
          routineId: 'r',
          ...(model === 'routineProfileMembership' ? { profileId: 'p' } : {}),
          version: 1,
        },
        data: expect.objectContaining({ version: 2 }),
      });
      await expect(
        executeRowVersionGuardedCrudOperation(db, 'owner', {
          ...base,
          op: 'PATCH',
          old: { ...key, version: 1 },
          data: { ...patch, version: 4 },
        }),
      ).rejects.toThrow(/version/);
      expect(store.updateMany).toHaveBeenCalledTimes(1);
    },
  );
  it('converges an offline terminal occurrence onto the canonical idempotency row', async () => {
    const routineOccurrence = occurrenceDelegate('running');
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PUT',
      type: 'routine_occurrences',
      id: 'desktop-local-id',
      data: {
        routine_id: 'routine-1',
        occurrence_key: 'routine:r1:wallclock:123',
        idempotency_key: 'identity-1: routine occurrence key',
        status: 'succeeded',
        owner_token: null,
        fencing_token: 2,
        resolution_state: 'Open',
      },
    });

    expect(routineOccurrence.findUnique).toHaveBeenCalledWith({
      where: { idempotencyKey: 'identity-1: routine occurrence key' },
      select: {
        id: true,
        identityId: true,
        routineId: true,
        occurrenceKey: true,
        status: true,
        triggerKind: true,
        resolutionState: true,
        resolvedAt: true,
        resolutionKind: true,
        becameDueAt: true,
        scheduledFor: true,
      },
    });
    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-1',
        idempotencyKey: 'identity-1: routine occurrence key',
        status: 'running',
      },
      data: expect.objectContaining({ status: 'succeeded', resolutionState: 'Open' }),
    });
    expect(routineOccurrence.upsert).not.toHaveBeenCalled();
  });

  it('does not let a replayed running row reopen a terminal occurrence', async () => {
    const routineOccurrence = occurrenceDelegate('succeeded');
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PUT',
      type: 'routine_occurrences',
      id: 'desktop-local-id',
      data: {
        routine_id: 'routine-1',
        occurrence_key: 'routine:r1:wallclock:123',
        idempotency_key: 'identity-1: routine occurrence key',
        status: 'running',
      },
    });

    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
    expect(routineOccurrence.upsert).not.toHaveBeenCalled();
  });

  it('rejects occurrence identities that belong to another identity', async () => {
    const routineOccurrence = occurrenceDelegate('running', 'identity-2');
    await expect(
      executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
        op: 'PUT',
        type: 'routine_occurrences',
        id: 'desktop-local-id',
        data: {
          routine_id: 'routine-1',
          occurrence_key: 'routine:r1:wallclock:123',
          idempotency_key: 'identity-1: routine occurrence key',
          status: 'succeeded',
        },
      }),
    ).rejects.toBeInstanceOf(PowerSyncPermanentUploadError);
    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it('resolves the stored idempotency key for a terminal PATCH', async () => {
    const routineOccurrence = occurrenceDelegate('running');
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'canonical-occurrence',
      data: { status: 'succeeded', resolution_state: 'Satisfied' },
    });

    expect(routineOccurrence.findFirst).toHaveBeenCalledWith({
      where: { id: 'canonical-occurrence', identityId: 'identity-1' },
      select: { idempotencyKey: true },
    });
    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-1',
        idempotencyKey: 'identity-1: routine occurrence key',
        resolutionState: 'Open',
      },
      data: expect.objectContaining({ status: 'succeeded', resolutionState: 'Satisfied' }),
    });
  });

  it('applies a legacy device completion PATCH to the canonical business-key row', async () => {
    const routineOccurrence = occurrenceDelegate('succeeded');
    routineOccurrence.findFirst.mockResolvedValue(null);
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'device-b-random-id',
      old: { idempotency_key: 'identity-1: routine occurrence key' },
      data: {
        status: 'succeeded',
        resolution_state: 'Satisfied',
        resolution_kind: 'ExplicitComplete',
      },
    });
    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-1',
        idempotencyKey: 'identity-1: routine occurrence key',
        resolutionState: 'Open',
      },
      data: {
        status: 'succeeded',
        resolutionState: 'Satisfied',
        resolutionKind: 'ExplicitComplete',
      },
    });
  });

  it.each([undefined, { idempotency_key: 'missing-business-key' }])(
    'rejects an unmatched completion PATCH with tracked keys %j',
    async (old) => {
      const routineOccurrence = occurrenceDelegate(null);
      routineOccurrence.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
          op: 'PATCH',
          type: 'routine_occurrences',
          id: 'device-b-random-id',
          old,
          data: { resolution_state: 'Satisfied' },
        }),
      ).rejects.toMatchObject({
        name: 'PowerSyncPermanentUploadError',
        code: 'sync_permanent_row',
        message: 'Routine occurrence is unavailable for this identity (rowId=device-b-random-id)',
      });
    },
  );

  it('rejects only the poisoned local transaction so the rest of the queue drains', async () => {
    const routineOccurrence = occurrenceDelegate(null);
    routineOccurrence.updateMany.mockResolvedValue({ count: 0 });
    const db = {
      $transaction: async <T>(work: (tx: { routineOccurrence: unknown }) => Promise<T>) =>
        work({ routineOccurrence }),
    };
    const poison = {
      ops: [
        {
          op: 'PATCH' as const,
          type: 'routine_occurrences',
          id: 'device-b-random-id',
          old: { idempotency_key: 'missing-business-key' },
          data: { resolution_state: 'Satisfied' },
        },
      ],
    };
    const healthy = {
      ops: [{ op: 'DELETE' as const, type: 'routine_occurrences', id: 'gone-row' }],
    };

    const rejection = await executeCrudBatch(db as never, 'identity-1', [poison, healthy]).then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(PowerSyncTransactionRejectedError);
    expect(rejection).toMatchObject({
      code: 'sync_transaction_rejected',
      transactionIndex: 0,
      transactionCount: 2,
      operationIndex: 0,
      operation: { op: 'PATCH', type: 'routine_occurrences', id: 'device-b-random-id' },
    });
    // After the client quarantines that one transaction, the remaining
    // queued transactions apply instead of retrying behind the poison row.
    await expect(executeCrudBatch(db as never, 'identity-1', [healthy])).resolves.toMatchObject({
      transactionCount: 1,
      operationCount: 1,
    });
  });

  it('rejects a canonical row that disappears before the update', async () => {
    const routineOccurrence = occurrenceDelegate('succeeded');
    routineOccurrence.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: 'canonical-occurrence',
        data: { resolution_state: 'Satisfied' },
      }),
    ).rejects.toMatchObject({
      name: 'Error',
      message: 'Routine occurrence is unavailable for this identity (rowId=canonical-occurrence)',
    });
  });

  it('rejects mutations to the canonical occurrence key', async () => {
    const routineOccurrence = occurrenceDelegate('running');
    await expect(
      executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: 'desktop-local-id',
        old: {
          idempotency_key: 'identity-1: routine occurrence key',
          routine_id: 'routine-1',
          occurrence_key: 'routine:r1:wallclock:123',
        },
        data: { occurrence_key: 'other-occurrence' },
      }),
    ).rejects.toThrow('cannot mutate occurrenceKey');
    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
  });
  it('never rewrites an adjudicated terminal state from a late PATCH', async () => {
    const routineOccurrence = occurrenceDelegate(
      'succeeded',
      'identity-1',
      'Satisfied',
      '2026-09-16T00:10:00.000Z',
    );
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'canonical-occurrence',
      data: {
        resolution_state: 'Skipped',
        resolved_at: '2026-09-16T00:20:00.000Z',
        resolution_kind: 'UserSkipped',
      },
    });

    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it('does not move a terminal anchor later on a duplicate PATCH', async () => {
    const routineOccurrence = occurrenceDelegate(
      'succeeded',
      'identity-1',
      'Satisfied',
      '2026-09-16T00:10:00.000Z',
    );
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'canonical-occurrence',
      data: {
        resolution_state: 'Satisfied',
        resolved_at: '2026-09-16T00:20:00.000Z',
        resolution_kind: 'ExplicitComplete',
      },
    });

    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it('moves a terminal anchor earlier without changing the terminal state', async () => {
    const routineOccurrence = occurrenceDelegate(
      'succeeded',
      'identity-1',
      'Satisfied',
      '2026-09-16T00:20:00.000Z',
    );
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'canonical-occurrence',
      data: {
        resolution_state: 'Satisfied',
        resolved_at: '2026-09-16T00:10:00.000Z',
        resolution_kind: 'ExplicitComplete',
      },
    });

    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-1',
        idempotencyKey: 'identity-1: routine occurrence key',
        resolutionState: 'Satisfied',
        resolutionKind: 'ExplicitComplete',
        resolvedAt: { gt: new Date('2026-09-16T00:10:00.000Z') },
      },
      data: { resolvedAt: new Date('2026-09-16T00:10:00.000Z') },
    });
  });
});

describe('local-v2 interaction upload immutability', () => {
  function fixture() {
    let stored: Record<string, unknown> | null = null;
    const routineInteraction = {
      ...delegate(),
      update: vi.fn(),
      findFirst: vi.fn(async () => stored),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
        stored ??= { ...create };
        return stored;
      }),
    };
    const db = {
      $transaction: async <T>(
        work: (tx: { routineInteraction: typeof routineInteraction }) => Promise<T>,
      ) => work({ routineInteraction }),
    };
    const data = {
      routine_id: 'routine-1',
      occurrence_key: 'occurrence-1',
      idempotency_key: 'command-1',
      action: 'Completed',
      metadata_json: JSON.stringify({ protocolVersion: 'local-v2' }),
    };
    const upload = (op: 'PUT' | 'PATCH' | 'DELETE', body = data) =>
      executeCrudBatch(db, 'identity-1', [
        { ops: [{ op, type: 'routine_interactions', id: 'fact-1', data: body }] },
      ]);
    return { routineInteraction, upload, data };
  }

  it.each(['PATCH', 'DELETE'] as const)(
    'rejects %s without mutating an existing fact',
    async (op) => {
      const { upload, routineInteraction } = fixture();
      await upload('PUT');
      await expect(upload(op)).rejects.toThrow('immutable');
      expect(routineInteraction.updateMany).not.toHaveBeenCalled();
      expect(routineInteraction.deleteMany).not.toHaveBeenCalled();
      expect(routineInteraction.upsert).toHaveBeenCalledTimes(1);
    },
  );

  it('inserts with an empty update and accepts identical replay without duplicating the fact', async () => {
    const { upload, routineInteraction } = fixture();
    await upload('PUT');
    await upload('PUT');
    expect(routineInteraction.upsert).toHaveBeenCalledTimes(2);
    expect(routineInteraction.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { idempotencyKey: 'command-1' }, update: {} }),
    );
    await expect(routineInteraction.upsert.mock.results[0].value).resolves.toEqual(
      await routineInteraction.upsert.mock.results[1].value,
    );
  });

  it.each([{ order: [0, 1, 0, 1] }, { order: [1, 0, 1, 0] }])(
    'preserves every immutable completion fact under upload order %j',
    async ({ order }) => {
      const stored = new Map<string, Record<string, unknown>>();
      const routineInteraction = {
        ...delegate(),
        update: vi.fn(),
        findFirst: async () => null,
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          const key = String(create.idempotencyKey);
          if (!stored.has(key)) stored.set(key, { ...create });
          return stored.get(key)!;
        },
      };
      const db = {
        $transaction: async <T>(
          work: (tx: { routineInteraction: typeof routineInteraction }) => Promise<T>,
        ) => work({ routineInteraction }),
      };
      for (const index of order) {
        await executeCrudBatch(db, 'identity-1', [
          {
            ops: [
              {
                op: 'PUT',
                type: 'routine_interactions',
                id: `fact-${index}`,
                data: {
                  routine_id: 'routine-1',
                  occurrence_key: 'occurrence-1',
                  idempotency_key: `command-${index}`,
                  action: index === 0 ? 'Completed' : 'Skipped',
                  metadata_json: JSON.stringify({ protocolVersion: 'local-v2' }),
                },
              },
            ],
          },
        ]);
      }
      expect([...stored.keys()].sort()).toEqual(['command-0', 'command-1']);
      expect(stored.get('command-0')).toMatchObject({ action: 'Completed' });
      expect(stored.get('command-1')).toMatchObject({ action: 'Skipped' });
    },
  );

  it('widens 30-day interaction durations to BigInt at the persistence boundary', async () => {
    const { upload, routineInteraction, data } = fixture();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;
    const long = {
      ...data,
      action: 'Snoozed',
      response_latency_ms: thirtyDaysMs,
      snooze_duration_ms: thirtyDaysMs,
    };
    await upload('PUT', long);
    await upload('PUT', long);

    expect(routineInteraction.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        create: expect.objectContaining({
          responseLatencyMs: BigInt(thirtyDaysMs),
          snoozeDurationMs: BigInt(thirtyDaysMs),
        }),
      }),
    );
    expect(routineInteraction.upsert).toHaveBeenCalledTimes(2);
  });

  it('rejects conflicting replay content', async () => {
    const { upload, data } = fixture();
    await upload('PUT');
    await expect(upload('PUT', { ...data, action: 'Skipped' })).rejects.toThrow(
      'conflicts with immutable fact',
    );
  });
});

describe('offline Elapsed convergence across upload, truth store and next generation', () => {
  const identityId = 'identity-1';
  const routineId = 'routine-1';
  const activatedAt = Date.parse('2026-09-28T00:00:00.000Z');
  const occurrenceKey = `routine:${routineId}:elapsed:activation-${activatedAt}:1`;

  function createDeviceDb() {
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
    const wrapper = {
      async execute(sql: string, parameters: unknown[] = []) {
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
      async writeTransaction<T>(callback: (tx: typeof wrapper) => Promise<T>): Promise<T> {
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
    });
  }

  function instantMs(value: unknown): number | null {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  class MemoryOccurrenceTable {
    readonly rows = new Map<string, Record<string, unknown>>();

    async findUnique(args: { where: { idempotencyKey: string } }) {
      const row = this.rows.get(args.where.idempotencyKey);
      return row ? { ...row } : null;
    }

    async findFirst(args: { where: { id: string; identityId: string } }) {
      for (const row of this.rows.values()) {
        if (row.id === args.where.id && row.identityId === args.where.identityId) {
          return { idempotencyKey: row.idempotencyKey };
        }
      }
      return null;
    }

    async upsert(args: {
      where: { idempotencyKey: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) {
      const existing = this.rows.get(args.where.idempotencyKey);
      if (existing) Object.assign(existing, args.update);
      else this.rows.set(args.where.idempotencyKey, { ...args.create });
    }

    async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
      let count = 0;
      for (const row of this.rows.values()) {
        if (!matchesWhere(row, args.where)) continue;
        Object.assign(row, args.data);
        count++;
      }
      return { count };
    }

    async deleteMany(args: { where: Record<string, unknown> }) {
      let count = 0;
      for (const [key, row] of this.rows) {
        if (!matchesWhere(row, args.where)) continue;
        this.rows.delete(key);
        count++;
      }
      return { count };
    }
  }

  function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, expected]) => {
      if (expected instanceof Date) return instantMs(row[key]) === expected.getTime();
      if (expected && typeof expected === 'object' && 'gt' in expected) {
        const actual = instantMs(row[key]);
        const bound = instantMs((expected as { gt: unknown }).gt);
        return actual != null && bound != null && actual > bound;
      }
      return row[key] === expected;
    });
  }

  function nextOccurrenceData(plan: {
    occurrenceKey: string;
    dueAt: number;
    runAt: number;
  }): Record<string, unknown> {
    const idempotencyKey = buildIdempotencyKeyString({
      identityId,
      source: 'routine',
      occurrenceKey: plan.occurrenceKey,
    });
    return {
      id: derivePrefixedId('RoutineOccurrence', [idempotencyKey]),
      identity_id: identityId,
      routine_id: routineId,
      source: 'routine',
      occurrence_key: plan.occurrenceKey,
      scheduled_for: encodeIsoInstant(plan.runAt),
      source_revision: '1',
      idempotency_key: idempotencyKey,
      status: 'succeeded',
      trigger_kind: 'Elapsed',
      became_due_at: encodeIsoInstant(plan.dueAt),
      resolution_state: 'Open',
      resolved_at: null,
      resolution_kind: null,
      resolution_reason: null,
      attempt: 1,
      fencing_token: 0,
      history_json: '[]',
      created_at: encodeIsoInstant(plan.dueAt),
      updated_at: encodeIsoInstant(plan.dueAt),
    };
  }

  it('converges two offline completions to one next Open occurrence and advances it', async () => {
    const dbA = createDeviceDb();
    const dbB = createDeviceDb();
    try {
      const storeA = new PowerSyncRoutineOccurrenceTruthStore(dbA as never);
      const storeB = new PowerSyncRoutineOccurrenceTruthStore(dbB as never);
      const open = {
        identityId,
        routineId,
        occurrenceKey,
        triggerKind: 'Elapsed' as const,
        becameDueAt: asInstant(activatedAt),
        sourceRevision: '1',
      };
      await storeA.ensureOpenOccurrence(open);
      await storeB.ensureOpenOccurrence(open);

      const completedA = activatedAt + 55 * 60_000;
      const completedB = activatedAt + 70 * 60_000;
      await storeA.applyInteraction({
        idempotencyKey: 'device-a-complete',
        identityId,
        routineId,
        occurrenceKey,
        action: 'Completed',
        actedAt: completedA,
        responseLatencyMs: 55 * 60_000,
      });
      await storeB.applyInteraction({
        idempotencyKey: 'device-b-complete',
        identityId,
        routineId,
        occurrenceKey,
        action: 'Completed',
        actedAt: completedB,
        responseLatencyMs: 70 * 60_000,
      });

      const server = new MemoryOccurrenceTable();
      const serverDb = { routineOccurrence: server };
      const [rawA] = await dbA.getAll<Record<string, unknown>>('SELECT * FROM routine_occurrences');
      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PUT',
        type: 'routine_occurrences',
        id: String(rawA!.id),
        data: rawA!,
      });
      const factsA = await storeA.listOccurrences({ identityId });
      const factsB = await storeB.listOccurrences({ identityId });
      const completedAAt = factsA[0]!.resolvedAt!;
      const completedBAt = factsB[0]!.resolvedAt!;

      const completionPatch = (resolvedAt: number) => ({
        resolution_state: 'Satisfied',
        resolved_at: encodeIsoInstant(resolvedAt),
        resolution_kind: 'ExplicitComplete',
        resolution_reason: null,
        updated_at: encodeIsoInstant(resolvedAt),
      });
      // Later completion lands first; the earlier upload must still win the anchor.
      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: String(rawA!.id),
        data: completionPatch(completedBAt),
      });
      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: String(rawA!.id),
        data: completionPatch(completedAAt),
      });

      const trigger = createElapsedTrigger({ durationMs: 60_000, anchor: 'last-satisfied' });
      if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
      const planFor = (occurrences: typeof factsA) =>
        computeDurableElapsedNextOccurrence({
          routineId,
          trigger,
          activatedAt,
          occurrences,
        })!;
      const planA = planFor(factsA);
      const planB = planFor(factsB);
      expect(planA.occurrenceKey).toBe(planB.occurrenceKey);
      expect(planA.dueAt).not.toBe(planB.dueAt);

      // Upload the later generation first, then the earlier one. The canonical
      // schedule anchor must still converge to the earlier completion.
      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PUT',
        type: 'routine_occurrences',
        id: String(nextOccurrenceData(planB).id),
        data: nextOccurrenceData(planB),
      });
      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PUT',
        type: 'routine_occurrences',
        id: String(nextOccurrenceData(planA).id),
        data: nextOccurrenceData(planA),
      });

      const canonicalCompleted = [...server.rows.values()].find(
        (row) => row.occurrenceKey === occurrenceKey,
      );
      expect(canonicalCompleted).toMatchObject({
        resolutionState: 'Satisfied',
        resolutionKind: 'ExplicitComplete',
      });
      expect(instantMs(canonicalCompleted!.resolvedAt)).toBe(completedAAt);

      const serverNext = [...server.rows.values()].filter(
        (row) => row.occurrenceKey === planA.occurrenceKey,
      );
      expect(serverNext).toHaveLength(1);
      expect(serverNext[0]).toMatchObject({ resolutionState: 'Open' });
      expect(instantMs(serverNext[0]!.becameDueAt)).toBe(Number(planA.dueAt));

      // Completing the single canonical next occurrence advances one more key.
      const nextCompletedAt = Number(planA.dueAt) + 5_000;
      await storeA.ensureOpenOccurrence({
        identityId,
        routineId,
        occurrenceKey: planA.occurrenceKey,
        triggerKind: 'Elapsed',
        becameDueAt: planA.dueAt,
        scheduledFor: planA.runAt,
        sourceRevision: '1',
      });
      await storeA.applyInteraction({
        idempotencyKey: 'device-a-next-complete',
        identityId,
        routineId,
        occurrenceKey: planA.occurrenceKey,
        action: 'Completed',
        actedAt: nextCompletedAt,
        responseLatencyMs: 5_000,
      });
      const afterFacts = await storeA.listOccurrences({ identityId });
      const after = planFor(afterFacts);
      expect(after.occurrenceKey).not.toBe(planA.occurrenceKey);
      expect(after.dueAt).toBe(nextCompletedAt + 60_000);

      await executeRoutineCompoundCrudOperation(serverDb, identityId, {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: String(serverNext[0]!.id),
        data: completionPatch(nextCompletedAt),
      });
      const serverFacts = [...server.rows.values()].map((row) => ({
        occurrenceKey: String(row.occurrenceKey),
        sourceRevision: row.sourceRevision == null ? null : String(row.sourceRevision),
        resolutionState: row.resolutionState as 'Open' | 'Satisfied' | 'Skipped' | 'Expired',
        resolvedAt: instantMs(row.resolvedAt),
      }));
      expect(planFor(serverFacts as typeof factsA).occurrenceKey).toBe(after.occurrenceKey);
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});
