import { InvocationAttempt } from '@memoflow/scheduler';
import { executeCrudBatch, PowerSyncTransactionRejectedError } from './crud-executor.js';
import { describe, expect, it, vi } from 'vitest';
import { normalizeCrudData } from './crud-normalization';

describe('normalizeCrudData', () => {
  it.each([0, 1, 2, 3])(
    'canonicalizes a task schedule with %i JSON wrappers before cloud storage',
    (depth) => {
      const schedule = { kind: 'OneTime', date: '2026-12-06', timing: { kind: 'AllDay' } };
      let uploaded: unknown = schedule;
      for (let i = 0; i < depth; i++) uploaded = JSON.stringify(uploaded);
      expect(normalizeCrudData('task_plans', { schedule: uploaded })).toEqual({ schedule });
    },
  );

  it('rejects invalid task schedules rather than persisting another JSON string', () => {
    expect(() =>
      normalizeCrudData('task_plans', { schedule: JSON.stringify({ kind: 'invalid' }) }),
    ).toThrow();
    expect(normalizeCrudData('task_plans', { name: 'Rename only' })).toEqual({
      name: 'Rename only',
    });
  });

  it('decodes PowerSync JSON text for Prisma scalar-list fields', () => {
    expect(normalizeCrudData('goals', { tags: '["work","focus"]' })).toEqual({
      tags: ['work', 'focus'],
    });
  });

  it('does not normalize retired Account.settings as a writable JSON field', () => {
    expect(
      normalizeCrudData('accounts', {
        profile: '{"nickname":"Sean"}',
        settings: '{"timezone":"UTC"}',
      }),
    ).toEqual({
      profile: { nickname: 'Sean' },
      settings: '{"timezone":"UTC"}',
    });
  });

  it('does not treat retired Account auth/contact flags as owned booleans', () => {
    expect(
      normalizeCrudData('accounts', {
        email_is_verified: 1,
        email_is_primary: 'false',
        phone_is_verified: 0,
      }),
    ).toEqual({
      emailIsVerified: 1,
      emailIsPrimary: 'false',
      phoneIsVerified: 0,
    });
  });

  it('decodes canonical preference payload JSON before Prisma persistence', () => {
    expect(
      normalizeCrudData('user_preference_records', {
        payload: '{"theme":"dark","language":"zh-CN"}',
      }),
    ).toEqual({
      payload: { theme: 'dark', language: 'zh-CN' },
    });
  });

  it('keeps JSON-looking text when the Prisma column is intentionally a string', () => {
    expect(normalizeCrudData('task_plans', { tags: '["work"]' })).toEqual({
      tags: '["work"]',
    });
  });

  it('maps expanded task-goal relation columns without reviving the JSON binding', () => {
    expect(
      normalizeCrudData('task_plans', {
        goal_id: 'goal-1',
        key_result_id: 'kr-1',
        goal_record_value: 2.5,
        goal_progress_trigger: 'EachCompletion',
      }),
    ).toEqual({
      goalId: 'goal-1',
      keyResultId: 'kr-1',
      goalRecordValue: 2.5,
      goalProgressTrigger: 'EachCompletion',
    });
  });

  it('decodes scheduler JSON text columns instead of double-encoding them (audit 06)', () => {
    expect(
      normalizeCrudData('scheduled_invocations', {
        payload: '{"routineId":"routine-1"}',
        tags: '["routine"]',
        source_revision: '7',
      }),
    ).toEqual({
      payload: { routineId: 'routine-1' },
      tags: ['routine'],
      sourceRevision: '7',
    });
    expect(normalizeCrudData('invocation_attempts', { result: '{"ok":true}' })).toEqual({
      result: { ok: true },
    });
    // Already-decoded values (cloud-originated rows) pass through untouched.
    expect(
      normalizeCrudData('scheduled_invocations', { payload: { routineId: 'r' }, tags: [] }),
    ).toEqual({ payload: { routineId: 'r' }, tags: [] });
  });

  it('keeps malformed JSON unchanged instead of corrupting an upload batch', () => {
    expect(normalizeCrudData('goals', { tags: '[invalid]' })).toEqual({
      tags: '[invalid]',
    });
  });
});

describe('integer boolean upload normalization (#1142)', () => {
  it('coerces a client INTEGER scheduled_invocations.retry_enabled upload to a Prisma boolean', () => {
    expect(normalizeCrudData('scheduled_invocations', { retry_enabled: 1 })).toEqual({
      retryEnabled: true,
    });
    expect(normalizeCrudData('scheduled_invocations', { retry_enabled: 0 })).toEqual({
      retryEnabled: false,
    });
  });

  it('coerces a client INTEGER invocation_attempts.failure_retryable upload to a Prisma boolean', () => {
    expect(normalizeCrudData('invocation_attempts', { failure_retryable: 1 })).toEqual({
      failureRetryable: true,
    });
    expect(normalizeCrudData('invocation_attempts', { failure_retryable: '0' })).toEqual({
      failureRetryable: false,
    });
  });

  it('coerces a client INTEGER scheduling receipt failure_retryable upload to a Prisma boolean', () => {
    expect(normalizeCrudData('scheduling_reconcile_operations', { failure_retryable: 1 })).toEqual({
      failureRetryable: true,
    });
    expect(
      normalizeCrudData('scheduling_reconcile_operations', { failure_retryable: '0' }),
    ).toEqual({ failureRetryable: false });
  });

  it('lands the whole upload batch when a scheduled_invocations row carries INTEGER booleans', async () => {
    const scheduledInvocation = {
      findFirst: vi.fn(async () => null),
      // Prisma rejects a non-boolean for a Boolean column with a validation
      // error that carries no P-code, so the whole request is rejected rather
      // than committing a partial batch (the production #1142 failure mode).
      createMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (typeof data.retryEnabled !== 'boolean') {
          throw new Error('PrismaClientValidationError: retryEnabled must be Boolean, got Int');
        }
        return { count: 1 };
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
      upsert: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    };
    const schedule = {
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    };
    const db = {
      $transaction: async <T>(
        work: (tx: {
          scheduledInvocation: typeof scheduledInvocation;
          schedule: typeof schedule;
        }) => Promise<T>,
      ) => work({ scheduledInvocation, schedule }),
    };

    await expect(
      executeCrudBatch(db, 'identity-1', [
        {
          ops: [
            {
              op: 'PUT',
              type: 'scheduled_invocations',
              id: 'invocation-1',
              data: {
                owner_type: 'plan',
                owner_id: 'plan-1',
                scheduling_key: 'plan-1:start',
                handler_key: 'task.start',
                payload_version: 1,
                payload: '{}',
                run_at: '2026-11-29T00:00:00.000Z',
                retry_enabled: 1,
                max_retries: 3,
                initial_delay_ms: 1000,
                max_delay_ms: 60000,
                backoff_multiplier: 2,
                priority: 'normal',
                status: 'pending',
                tags: '[]',
              },
            },
            {
              op: 'PUT',
              type: 'schedules',
              id: 'schedule-1',
              data: { title: 'sibling', version: 1 },
            },
          ],
        },
      ]),
    ).resolves.toMatchObject({ operationCount: 2 });

    expect(scheduledInvocation.createMany).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: 'invocation-1',
        retryEnabled: true,
        payload: {},
        tags: [],
      }),
      skipDuplicates: true,
    });
    expect(schedule.createMany).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: 'schedule-1', title: 'sibling', version: 1 }),
      skipDuplicates: true,
    });
  });
});

describe('account profile upload normalization', () => {
  it('replaces a null nickname before an accounts row is persisted', () => {
    expect(
      normalizeCrudData('accounts', {
        profile: JSON.stringify({
          nickname: null,
          realName: null,
          avatarUrl: null,
          bio: null,
          gender: 'PreferNotToSay',
          birthday: null,
        }),
      }),
    ).toEqual({
      profile: {
        nickname: 'User',
        realName: null,
        avatarUrl: null,
        bio: null,
        gender: 'PreferNotToSay',
        birthday: null,
      },
    });
  });

  it('leaves a valid nickname unchanged', () => {
    expect(normalizeCrudData('accounts', { profile: '{"nickname":"Ada"}' })).toEqual({
      profile: { nickname: 'Ada' },
    });
  });

  it('replaces a null profile with a usable default profile', () => {
    expect(normalizeCrudData('accounts', { profile: 'null' })).toEqual({
      profile: { nickname: 'User' },
    });
  });

  it('normalizes the profile value passed to the Prisma upsert', async () => {
    const delegate = {
      upsert: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    };
    const db = {
      $transaction: async <T>(work: (tx: { account: typeof delegate }) => Promise<T>) =>
        work({ account: delegate }),
    };
    const id = 'IdentityId_00000000-0000-4000-8000-000000000001';

    await executeCrudBatch(db, id, [
      {
        ops: [
          {
            op: 'PUT',
            type: 'accounts',
            id,
            data: { profile: '{"nickname":null,"gender":"PreferNotToSay"}' },
          },
        ],
      },
    ]);

    expect(delegate.upsert).toHaveBeenCalledWith({
      where: { id },
      create: { profile: { nickname: 'User', gender: 'PreferNotToSay' }, id },
      update: { profile: { nickname: 'User', gender: 'PreferNotToSay' }, id },
    });
  });
});

describe('AI conversation archive state upload', () => {
  it.each(['Archived', 'Active'])(
    'preserves activity order and ownership for a changed-column %s patch',
    async (status) => {
      const updatedAt = new Date('2026-10-01T00:00:00Z');
      const delegate = {
        upsert: vi.fn(),
        deleteMany: vi.fn(),
        update: vi.fn(),
        findFirst: vi.fn(async () => ({ updatedAt })),
      };
      const db = {
        $transaction: async <T>(work: (tx: { aiConversation: typeof delegate }) => Promise<T>) =>
          work({ aiConversation: delegate }),
      };
      await executeCrudBatch(db, 'owner', [
        { ops: [{ op: 'PATCH', type: 'ai_conversations', id: 'conversation', data: { status } }] },
      ]);
      expect(delegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'conversation', identityId: 'owner', deletedAt: null },
        select: { updatedAt: true },
      });
      expect(delegate.update).toHaveBeenCalledWith({
        where: { id: 'conversation', identityId: 'owner', deletedAt: null },
        data: { status, identityId: 'owner', updatedAt },
      });
      expect(delegate.upsert).not.toHaveBeenCalled();
    },
  );
  it('acknowledges a stale archive for a deleted/foreign conversation without recreating it', async () => {
    const delegate = {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(async () => null),
    };
    const db = {
      $transaction: async <T>(work: (tx: { aiConversation: typeof delegate }) => Promise<T>) =>
        work({ aiConversation: delegate }),
    };
    await executeCrudBatch(db, 'owner', [
      {
        ops: [{ op: 'PATCH', type: 'ai_conversations', id: 'deleted', data: { status: 'Active' } }],
      },
    ]);
    expect(delegate.update).not.toHaveBeenCalled();
    expect(delegate.upsert).not.toHaveBeenCalled();
  });
});

describe('conversation title upload ordering', () => {
  it.each([
    ['automatic', 'manual'],
    ['manual', 'automatic'],
  ] as const)(
    'keeps manual titles across offline uploads in order %s then %s',
    async (first, second) => {
      const current = {
        name: '快速对话',
        version: 1,
        identityId: 'owner',
        deletedAt: null as Date | null,
      };
      const delegate = {
        upsert: vi.fn(),
        update: vi.fn(),
        deleteMany: vi.fn(),
        updateMany: vi.fn(async ({ where, data }) => {
          if (
            where.identityId === current.identityId &&
            !current.deletedAt &&
            current.version < where.version.lt
          )
            Object.assign(current, data);
        }),
      };
      const db = {
        $transaction: async <T>(work: (tx: { aiConversation: typeof delegate }) => Promise<T>) =>
          work({ aiConversation: delegate }),
      };
      const upload = (kind: string, owner = 'owner') =>
        executeCrudBatch(db, owner, [
          {
            ops: [
              {
                op: 'PATCH',
                type: 'ai_conversations',
                id: 'conversation',
                data:
                  kind === 'manual'
                    ? { name: '人工标题', version: 3 }
                    : { name: '自动标题', version: 2 },
              },
            ],
          },
        ]);
      await upload(first);
      await upload(second);
      await upload('automatic');
      expect(current.name).toBe('人工标题');
      expect(current.version).toBe(3);
      await upload('manual', 'foreign');
      expect(current.identityId).toBe('owner');
      expect(delegate.update).not.toHaveBeenCalled();
    },
  );
});

it('preserves an archive coalesced with a title patch without carrying the stale name into the status write', async () => {
  const updatedAt = new Date('2026-10-31T00:00:00Z');
  const delegate = {
    upsert: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(async () => ({ updatedAt })),
  };
  const db = {
    $transaction: async <T>(work: (tx: { aiConversation: typeof delegate }) => Promise<T>) =>
      work({ aiConversation: delegate }),
  };
  await executeCrudBatch(db, 'owner', [
    {
      ops: [
        {
          op: 'PATCH',
          type: 'ai_conversations',
          id: 'conversation',
          data: { name: 'old auto', version: 2, status: 'Archived' },
        },
      ],
    },
  ]);
  expect(delegate.update).toHaveBeenCalledWith({
    where: { id: 'conversation', identityId: 'owner', deletedAt: null },
    data: { status: 'Archived', updatedAt },
  });
});

describe('generic PUT natural-key convergence (#1125)', () => {
  const attemptData = {
    invocation_id: 'invocation-1',
    attempt_number: 2,
    started_at: '2026-11-18T04:48:00.000Z',
    outcome: 'succeeded',
  };

  function attemptDelegate(existingId: string | null) {
    return {
      findFirst: vi.fn(async () => (existingId ? { id: existingId } : null)),
      upsert: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    };
  }

  function scheduleDelegate() {
    return {
      upsert: vi.fn(async () => undefined),
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => undefined),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    };
  }

  it('converges independent cloud/desktop attempt 1 PUTs and replay without errors (#1127)', async () => {
    const start = (workerId: string) =>
      InvocationAttempt.start({
        identityId: 'identity-1',
        invocationId: 'invocation-1',
        attemptNumber: 1,
        workerId,
      }).toState();
    const cloud = start('cloud');
    const desktop = start('desktop');
    const rows = new Map<string, Record<string, unknown>>([[cloud.id, cloud]]);
    const invocationAttempt = {
      findFirst: vi.fn(async () => ({ id: cloud.id })),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          rows.set(where.id, { ...rows.get(where.id), ...data });
        },
      ),
      upsert: vi.fn(
        async ({ where, create }: { where: { id: string }; create: Record<string, unknown> }) => {
          rows.set(where.id, { ...rows.get(where.id), ...create });
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    };
    const db = {
      $transaction: async <T>(
        work: (tx: { invocationAttempt: typeof invocationAttempt }) => Promise<T>,
      ) => work({ invocationAttempt }),
    };
    const batch = [
      {
        ops: [
          {
            op: 'PUT' as const,
            type: 'invocation_attempts',
            id: desktop.id,
            data: { ...attemptData, attempt_number: 1 },
          },
        ],
      },
    ];
    await executeCrudBatch(db, 'identity-1', batch);
    await executeCrudBatch(db, 'identity-1', batch);
    expect(desktop.id).toBe(cloud.id);
    expect(rows.size).toBe(1);
    expect(invocationAttempt.upsert).toHaveBeenCalledTimes(2);
    expect(invocationAttempt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: cloud.id } }),
    );
  });
  it('merges an attempt with a different id onto the existing natural-key row', async () => {
    const invocationAttempt = attemptDelegate('server-attempt');
    const db = {
      $transaction: async <T>(
        work: (tx: { invocationAttempt: typeof invocationAttempt }) => Promise<T>,
      ) => work({ invocationAttempt }),
    };

    await executeCrudBatch(db, 'identity-1', [
      {
        ops: [{ op: 'PUT', type: 'invocation_attempts', id: 'client-attempt', data: attemptData }],
      },
    ]);

    expect(invocationAttempt.findFirst).toHaveBeenCalledWith({
      where: { identityId: 'identity-1', invocationId: 'invocation-1', attemptNumber: 2 },
      select: { id: true },
    });
    expect(invocationAttempt.update).toHaveBeenCalledWith({
      where: { id: 'server-attempt' },
      data: expect.objectContaining({
        identityId: 'identity-1',
        invocationId: 'invocation-1',
        attemptNumber: 2,
        outcome: 'succeeded',
      }),
    });
    expect(invocationAttempt.update.mock.calls[0]?.[0].data).not.toHaveProperty('id');
    expect(invocationAttempt.upsert).not.toHaveBeenCalled();
  });

  it('replays a converged PUT without creating a duplicate row', async () => {
    const invocationAttempt = attemptDelegate('server-attempt');
    const db = {
      $transaction: async <T>(
        work: (tx: { invocationAttempt: typeof invocationAttempt }) => Promise<T>,
      ) => work({ invocationAttempt }),
    };
    const batch = [
      {
        ops: [
          {
            op: 'PUT' as const,
            type: 'invocation_attempts',
            id: 'client-attempt',
            data: attemptData,
          },
        ],
      },
    ];

    await executeCrudBatch(db, 'identity-1', batch);
    await executeCrudBatch(db, 'identity-1', batch);

    expect(invocationAttempt.upsert).not.toHaveBeenCalled();
    expect(invocationAttempt.update).toHaveBeenCalledTimes(2);
  });

  it('rolls back the whole original transaction and rejects it when one operation is permanently invalid', async () => {
    const committed = {
      goalRecords: new Set<string>(),
      keyResults: new Set<string>(),
    };
    let staged = committed;
    const goalRecord = {
      upsert: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(async () => ({
        id: 'record-1',
        identityId: 'identity-1',
        keyResultId: 'kr-1',
        sourceType: null,
        sourceId: null,
        retractedAt: null,
      })),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        staged.goalRecords.delete(where.id);
        return { count: 1 };
      }),
    };
    const keyResult = {
      upsert: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id === 'kr-1') {
          throw Object.assign(new Error('Foreign key constraint failed'), {
            code: 'P2003',
            meta: { modelName: 'KeyResult', field_name: 'goal_records_key_result_id_fkey' },
          });
        }
        staged.keyResults.delete(where.id);
      }),
    };
    const $transaction = vi.fn(
      async <T>(work: (tx: Record<string, unknown>) => Promise<T>): Promise<T> => {
        // Model Postgres/Prisma rollback: only a returning callback commits.
        staged = {
          goalRecords: new Set(committed.goalRecords),
          keyResults: new Set(committed.keyResults),
        };
        const result = await work({ goalRecord, keyResult });
        committed.goalRecords = staged.goalRecords;
        committed.keyResults = staged.keyResults;
        return result;
      },
    );
    const db = { $transaction };

    const rejection = await executeCrudBatch(db, 'identity-1', [
      {
        ops: [
          { op: 'DELETE', type: 'goal_records', id: 'record-1' },
          { op: 'DELETE', type: 'key_results', id: 'kr-1' },
        ],
      },
    ]).then(
      () => null,
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(PowerSyncTransactionRejectedError);
    expect(rejection).toMatchObject({
      code: 'sync_transaction_rejected',
      transactionIndex: 0,
      transactionCount: 1,
      operationIndex: 1,
      prismaCode: 'P2003',
      operation: { op: 'DELETE', type: 'key_results', id: 'kr-1' },
    });
    // The sibling history deletion never commits outside the rejected transaction.
    expect([...committed.goalRecords]).toEqual([]);
    expect([...committed.keyResults]).toEqual([]);
    expect(goalRecord.deleteMany).toHaveBeenCalledOnce();
    // No per-operation replay: one failed request, no second transaction.
    expect($transaction).toHaveBeenCalledOnce();
  });

  it('still rejects the batch for transient infrastructure errors', async () => {
    const schedule = scheduleDelegate();
    schedule.createMany.mockRejectedValue(
      Object.assign(new Error('Timed out fetching a connection'), { code: 'P2024' }),
    );
    const db = {
      $transaction: async <T>(work: (tx: { schedule: typeof schedule }) => Promise<T>) =>
        work({ schedule }),
    };

    await expect(
      executeCrudBatch(db, 'identity-1', [
        {
          ops: [
            {
              op: 'PUT',
              type: 'schedules',
              id: 'schedule-1',
              data: { title: 'retry me', range_kind: 'Timed', version: 1 },
            },
          ],
        },
      ]),
    ).rejects.toMatchObject({ code: 'P2024' });
  });
});

describe('semantic time upload normalization (#1332)', () => {
  it('canonicalizes explicit-offset instant fields to UTC ISO strings', () => {
    expect(
      normalizeCrudData('routine_occurrences', {
        became_due_at: '2026-12-11T11:37:09.452+08:00',
        resolved_at: null,
      }),
    ).toEqual({
      becameDueAt: '2026-12-11T03:37:09.452Z',
      resolvedAt: null,
    });
  });

  it('rejects timezone-less strings and bare Ymd values for instant fields', () => {
    expect(() =>
      normalizeCrudData('routine_occurrences', {
        became_due_at: '2026-12-11T03:37:09.452000',
      }),
    ).toThrow(TypeError);
    expect(() =>
      normalizeCrudData('routine_occurrences', {
        became_due_at: '2026-12-11',
      }),
    ).toThrow(TypeError);
  });

  it('preserves valid Ymd fields and rejects invalid Ymd or ISO instant strings for Ymd fields', () => {
    expect(
      normalizeCrudData('task_occurrences', {
        schedule_date: '2026-12-11',
      }),
    ).toEqual({
      scheduleDate: '2026-12-11',
    });
    expect(() =>
      normalizeCrudData('task_occurrences', {
        schedule_date: '2026-12-11T00:00:00.000Z',
      }),
    ).toThrow(TypeError);
  });
});
