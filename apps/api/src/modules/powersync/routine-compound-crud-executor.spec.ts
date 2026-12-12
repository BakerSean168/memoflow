import { executeCrudBatch } from './crud-executor.js';
import { describe, expect, it, vi } from 'vitest';
import { executeRoutineCompoundCrudOperation } from './routine-compound-crud-executor.js';

function delegate() {
  return {
    upsert: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
}

function occurrenceDelegate(status: string | null, identityId = 'identity-1') {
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
          },
    ),
    upsert: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 1 })),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
}

describe('Routine compound-key PowerSync CRUD executor', () => {
  it('upserts membership by the canonical composite key and normalizes booleans', async () => {
    const routineProfileMembership = delegate();
    await executeRoutineCompoundCrudOperation({ routineProfileMembership }, 'identity-1', {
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

    expect(routineProfileMembership.upsert).toHaveBeenCalledWith({
      where: {
        identityId_profileId_routineId: {
          identityId: 'identity-1',
          profileId: 'work',
          routineId: 'routine-1',
        },
      },
      create: expect.objectContaining({
        identityId: 'identity-1',
        profileId: 'work',
        routineId: 'routine-1',
        enabled: true,
      }),
      update: expect.objectContaining({ enabled: true, version: 1 }),
    });
    expect(routineProfileMembership.upsert.mock.calls[0]?.[0].update).not.toHaveProperty(
      'createdAt',
    );
  });

  it('uses tracked previous keys for membership PATCH/DELETE and rejects key mutation', async () => {
    const routineProfileMembership = delegate();
    const db = { routineProfileMembership };
    const old = { profile_id: 'work', routine_id: 'routine-1' };

    await executeRoutineCompoundCrudOperation(db, 'identity-1', {
      op: 'PATCH',
      type: 'routine_profile_memberships',
      id: 'local-row-id',
      old,
      data: { enabled: 0, updated_at: '2026-09-16T01:00:00.000Z' },
    });
    expect(routineProfileMembership.updateMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', profileId: 'work', routineId: 'routine-1' },
      data: expect.objectContaining({ enabled: false }),
    });

    await executeRoutineCompoundCrudOperation(db, 'identity-1', {
      op: 'DELETE',
      type: 'routine_profile_memberships',
      id: 'local-row-id',
      old,
    });
    expect(routineProfileMembership.deleteMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', profileId: 'work', routineId: 'routine-1' },
    });

    await expect(
      executeRoutineCompoundCrudOperation(db, 'identity-1', {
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

    await executeRoutineCompoundCrudOperation(db, 'identity-1', {
      op: 'PUT',
      type: 'routine_temporary_overrides',
      id: 'local-row-id',
      data: {
        routine_id: 'routine-1',
        override_json: '{"reason":"meeting"}',
        created_at: '2026-09-16T00:00:00.000Z',
        updated_at: '2026-09-16T00:00:00.000Z',
      },
    });
    expect(routineTemporaryOverride.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { identityId_routineId: { identityId: 'identity-1', routineId: 'routine-1' } },
        create: expect.objectContaining({ identityId: 'identity-1', routineId: 'routine-1' }),
      }),
    );

    await executeRoutineCompoundCrudOperation(db, 'identity-1', {
      op: 'DELETE',
      type: 'routine_temporary_overrides',
      id: 'local-row-id',
      old: { routine_id: 'routine-1' },
    });
    expect(routineTemporaryOverride.deleteMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', routineId: 'routine-1' },
    });
  });

  it('fails closed when a compound-key delete lacks tracked previous values', async () => {
    await expect(
      executeRoutineCompoundCrudOperation({ routineProfileMembership: delegate() }, 'identity-1', {
        op: 'DELETE',
        type: 'routine_profile_memberships',
        id: 'local-row-id',
      }),
    ).rejects.toThrow('requires profileId');
  });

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
    ).rejects.toThrow('unavailable for this identity');
    expect(routineOccurrence.updateMany).not.toHaveBeenCalled();
  });

  it('resolves the stored idempotency key for a PATCH that only changes status', async () => {
    const routineOccurrence = occurrenceDelegate('running');
    await executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
      op: 'PATCH',
      type: 'routine_occurrences',
      id: 'canonical-occurrence',
      data: { status: 'succeeded', resolution_state: 'Resolved' },
    });

    expect(routineOccurrence.findFirst).toHaveBeenCalledWith({
      where: { id: 'canonical-occurrence', identityId: 'identity-1' },
      select: { idempotencyKey: true },
    });
    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-1',
        idempotencyKey: 'identity-1: routine occurrence key',
      },
      data: expect.objectContaining({ status: 'succeeded', resolutionState: 'Resolved' }),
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
      data: { status: 'succeeded', resolution_state: 'Resolved', resolution_kind: 'Completed' },
    });
    expect(routineOccurrence.updateMany).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', idempotencyKey: 'identity-1: routine occurrence key' },
      data: { status: 'succeeded', resolutionState: 'Resolved', resolutionKind: 'Completed' },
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
          data: { resolution_state: 'Resolved' },
        }),
      ).rejects.toThrow('Routine occurrence is unavailable for this identity');
    },
  );

  it('rejects a canonical row that disappears before the update', async () => {
    const routineOccurrence = occurrenceDelegate('succeeded');
    routineOccurrence.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      executeRoutineCompoundCrudOperation({ routineOccurrence }, 'identity-1', {
        op: 'PATCH',
        type: 'routine_occurrences',
        id: 'canonical-occurrence',
        data: { resolution_state: 'Resolved' },
      }),
    ).rejects.toThrow('Routine occurrence is unavailable for this identity');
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
    expect(routineInteraction.upsert.mock.results[0].value).resolves.toEqual(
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

  it('rejects conflicting replay content', async () => {
    const { upload, data } = fixture();
    await upload('PUT');
    await expect(upload('PUT', { ...data, action: 'Skipped' })).rejects.toThrow(
      'conflicts with immutable fact',
    );
  });
});
