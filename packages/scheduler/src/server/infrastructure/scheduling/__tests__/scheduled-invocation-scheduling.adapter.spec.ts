import { describe, expect, it, vi } from 'vitest';
import type {
  ScheduledIntent,
  ScheduledInvocation as ScheduledInvocationState,
  SchedulingOwner,
} from '@memoflow/schedule-contracts';
import { buildSchedulingKey, SchedulingReconcileError } from '../../../../scheduling';
import { ScheduledInvocation } from '../../../domain/entities/scheduled-invocation';
import type { IScheduledInvocationRepository } from '../../../domain/repositories/i-scheduled-invocation-repository';
import { createScheduledInvocationSchedulingPort } from '../scheduled-invocation-scheduling.adapter';

const retryPolicy = {
  enabled: true,
  maxRetries: 3,
  initialDelayMs: 5_000,
  maxDelayMs: 60_000,
  backoffMultiplier: 2,
} as const;

function makeIntent(
  owner: SchedulingOwner,
  overrides: Partial<ScheduledIntent> = {},
): ScheduledIntent {
  return {
    schedulingKey: buildSchedulingKey(owner.type, owner.id, 'occurrence-1'),
    handlerKey: 'routine.wallclock.fire',
    runAt: 1_800_000_060_000,
    payloadVersion: 1,
    payload: { occurrenceId: 'occurrence-1' },
    sourceRevision: 1,
    retryPolicy,
    priority: 'normal',
    timeoutMs: null,
    observability: { name: 'Routine', tags: ['routine'] },
    ...overrides,
  };
}

function materialize(
  owner: SchedulingOwner,
  intent: ScheduledIntent,
  status: ScheduledInvocationState['status'] = 'pending',
): ScheduledInvocationState {
  const invocation = ScheduledInvocation.create({
    id: 'invocation-1',
    identityId: owner.identityId,
    owner,
    schedulingKey: intent.schedulingKey,
    handlerKey: intent.handlerKey,
    payloadVersion: intent.payloadVersion,
    payload: intent.payload,
    runAt: intent.runAt,
    sourceRevision: intent.sourceRevision ?? null,
    retryPolicy,
    priority: intent.priority ?? 'normal',
    timeoutMs: intent.timeoutMs ?? null,
    name: intent.observability?.name ?? null,
    tags: intent.observability?.tags ?? [],
    now: 1_800_000_000_000,
  });
  const state = invocation.toState();
  return status === 'pending' ? state : { ...state, status };
}

function createRepository(initial: readonly ScheduledInvocationState[]) {
  let stored = [...initial];
  const receipts: unknown[] = [];

  const repository = {
    findByOwner: vi.fn(async () => stored),
    save: vi.fn(async (invocation: ScheduledInvocationState) => {
      const index = stored.findIndex((item) => item.id === invocation.id);
      if (index >= 0) stored[index] = invocation;
      else stored.push(invocation);
    }),
    supersedeStale: vi.fn(
      async (_owner: SchedulingOwner, keepSchedulingKeys: readonly string[]) => {
        const keep = new Set(keepSchedulingKeys);
        let count = 0;
        stored = stored.map((item) => {
          // Mirror the real repositories: only unfinished deliveries can be
          // cancelled; terminal history is immutable (audit 09).
          if (
            keep.has(item.schedulingKey) ||
            !['pending', 'running', 'retry_wait'].includes(item.status)
          )
            return item;
          count += 1;
          return {
            ...item,
            status: 'superseded' as const,
            claimToken: null,
            claimExpiresAt: null,
            nextAttemptAt: null,
            fencingToken: item.fencingToken + 1,
          };
        });
        return count;
      },
    ),
    appendSchedulingReconcileReceipt: vi.fn(async (receipt: unknown) => {
      receipts.push(receipt);
    }),
    withTransaction: vi.fn(
      async <T>(work: (tx: IScheduledInvocationRepository) => Promise<T>): Promise<T> =>
        work(repository as unknown as IScheduledInvocationRepository),
    ),
  } as unknown as IScheduledInvocationRepository;

  return {
    repository,
    current: () => stored,
    receipts,
  };
}

describe('ScheduledInvocationSchedulingAdapter', () => {
  it('returns empty and unchanged receipts but only persists changes', async () => {
    const owner = { identityId: 'identity-1', type: 'task-plan', id: 'plan-1' };
    const fixture = createRepository([]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository);
    const intent = makeIntent(owner);
    expect(await port.reconcile(owner, [])).toMatchObject({ status: 'succeeded', desiredCount: 0 });
    const created = await port.reconcile(owner, [intent]);
    expect(await port.reconcile(owner, [intent])).toMatchObject({ unchangedCount: 1 });
    const deleted = await port.removeOwner(owner);
    expect(deleted.deletedCount).toBe(1);
    expect(fixture.receipts).toEqual([created, deleted]);
  });

  it('records a failed transaction without syncing the raw error', async () => {
    const fixture = createRepository([]);
    vi.mocked(fixture.repository.findByOwner).mockRejectedValueOnce(new Error('private detail'));
    const port = createScheduledInvocationSchedulingPort(fixture.repository);
    await expect(
      port.reconcile({ identityId: 'i', type: 'task-plan', id: 'p' }, []),
    ).rejects.toThrow('private detail');
    expect(fixture.receipts).toMatchObject([
      { status: 'failed', failure: { code: 'TRANSACTION_FAILED' } },
    ]);
    expect(JSON.stringify(fixture.receipts)).not.toContain('private detail');
  });

  it('rejects duplicate desired scheduling keys before writing', async () => {
    const withTransaction = vi.fn();
    const repository = { withTransaction } as unknown as IScheduledInvocationRepository;
    const port = createScheduledInvocationSchedulingPort(repository, {
      now: () => 1_800_000_000_000,
      operationIdFactory: () => 'operation:duplicate-key',
    });
    const owner = { identityId: 'identity-1', type: 'task-plan', id: 'plan-1' };
    const schedulingKey = buildSchedulingKey(owner.type, owner.id, 'reminder:1');
    const desired = {
      schedulingKey,
      handlerKey: 'task.reminder.fire',
      runAt: 1_800_000_060_000,
      payloadVersion: 1,
      payload: { occurrenceId: 'occurrence-1' },
    };

    await expect(port.reconcile(owner, [desired, { ...desired }])).rejects.toMatchObject({
      name: SchedulingReconcileError.name,
      receipt: {
        status: 'failed',
        failure: { code: 'DUPLICATE_SCHEDULING_KEY', retryable: false },
      },
    });
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('re-arms an unchanged superseded stable scheduling identity when it becomes desired again', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const intent = makeIntent(owner);
    const fixture = createRepository([materialize(owner, intent, 'superseded')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_001_000,
      operationIdFactory: () => 'operation:rearm-same',
    });

    const receipt = await port.reconcile(owner, [intent]);

    expect(receipt).toMatchObject({
      status: 'succeeded',
      desiredCount: 1,
      createdCount: 0,
      updatedCount: 1,
      unchangedCount: 0,
    });
    expect(fixture.current()[0]).toMatchObject({
      schedulingKey: intent.schedulingKey,
      status: 'pending',
      sourceRevision: 1,
    });
  });

  it('re-arms a superseded stable scheduling identity with the latest desired semantics', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const original = makeIntent(owner);
    const changed = makeIntent(owner, {
      sourceRevision: 2,
      payload: { occurrenceId: 'occurrence-1', label: 'updated' },
      observability: { name: 'Routine Updated', tags: ['routine'] },
    });
    const fixture = createRepository([materialize(owner, original, 'superseded')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_002_000,
      operationIdFactory: () => 'operation:rearm-changed',
    });

    const receipt = await port.reconcile(owner, [changed]);

    expect(receipt.updatedCount).toBe(1);
    expect(fixture.current()[0]).toMatchObject({
      status: 'pending',
      sourceRevision: 2,
      payload: { occurrenceId: 'occurrence-1', label: 'updated' },
      observability: {
        name: 'Routine Updated',
        tags: ['routine', 'execution-domain:cloud'],
      },
    });
  });

  it('treats a persisted string revision that equals the desired number as unchanged', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const stored = makeIntent(owner, { sourceRevision: '1' });
    const fixture = createRepository([materialize(owner, stored, 'dead_letter')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_004_000,
      operationIdFactory: () => 'operation:terminal-serialized-revision',
    });

    const receipt = await port.reconcile(owner, [makeIntent(owner)]);

    expect(receipt).toMatchObject({
      status: 'succeeded',
      createdCount: 0,
      updatedCount: 0,
      deletedCount: 0,
      unchangedCount: 1,
    });
    expect(fixture.current()[0]?.status).toBe('dead_letter');
  });

  it('reissues a new occurrence key when a terminal elapsed intent changed', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const occurrenceKey = 'routine:routine-1:elapsed:activation-1799990000000:2';
    const original = makeIntent(owner, {
      schedulingKey: buildSchedulingKey('routine.elapsed', owner.id, occurrenceKey),
      handlerKey: 'routine.elapsed.fire',
      payload: { routineId: owner.id, occurrenceKey, scheduledFor: 1_800_000_060_000 },
    });
    const changed = makeIntent(owner, {
      schedulingKey: original.schedulingKey,
      handlerKey: 'routine.elapsed.fire',
      payload: original.payload,
      sourceRevision: 2,
    });
    const fixture = createRepository([materialize(owner, original, 'dead_letter')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_003_000,
      operationIdFactory: () => 'operation:terminal-reissue',
    });

    const receipt = await port.reconcile(owner, [changed]);

    expect(receipt).toMatchObject({
      status: 'succeeded',
      desiredCount: 1,
      createdCount: 1,
      updatedCount: 0,
      unchangedCount: 0,
    });
    const [terminal, reissued] = fixture.current();
    expect(terminal).toMatchObject({
      schedulingKey: original.schedulingKey,
      status: 'dead_letter',
      sourceRevision: 1,
    });
    expect(reissued?.schedulingKey).not.toBe(original.schedulingKey);
    expect(reissued).toMatchObject({
      status: 'pending',
      handlerKey: 'routine.elapsed.fire',
      payload: original.payload,
      sourceRevision: 2,
    });
  });

  it('does not duplicate a reissued occurrence key across repeated sweeps', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const occurrenceKey = 'routine:routine-1:elapsed:activation-1799990000000:1';
    const original = makeIntent(owner, {
      schedulingKey: buildSchedulingKey('routine.elapsed', owner.id, occurrenceKey),
      handlerKey: 'routine.elapsed.fire',
      payload: { routineId: owner.id, occurrenceKey, scheduledFor: 1_800_000_060_000 },
    });
    const changed = makeIntent(owner, {
      schedulingKey: original.schedulingKey,
      handlerKey: 'routine.elapsed.fire',
      payload: original.payload,
      sourceRevision: 2,
    });
    const fixture = createRepository([materialize(owner, original, 'dead_letter')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_003_000,
      operationIdFactory: () => 'operation:terminal-reissue-idempotent',
    });

    await port.reconcile(owner, [changed]);
    const second = await port.reconcile(owner, [changed]);

    expect(second).toMatchObject({
      status: 'succeeded',
      createdCount: 0,
      updatedCount: 0,
      unchangedCount: 1,
    });
    expect(fixture.current()).toHaveLength(2);
    expect(fixture.current()[0]).toMatchObject({
      schedulingKey: original.schedulingKey,
      status: 'dead_letter',
    });
    expect(fixture.current()[1]?.status).toBe('pending');
  });

  it('reissues a changed execution-terminal stable identity instead of failing repair', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const original = makeIntent(owner);
    const changed = makeIntent(owner, { sourceRevision: 2 });
    const fixture = createRepository([materialize(owner, original, 'succeeded')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_003_000,
      operationIdFactory: () => 'operation:terminal-reissue-succeeded',
    });

    const receipt = await port.reconcile(owner, [changed]);

    expect(receipt).toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect(fixture.current()[0]?.status).toBe('succeeded');
    expect(fixture.current()[1]).toMatchObject({ status: 'pending', sourceRevision: 2 });
  });

  it('reissues a real revision change when the persisted revision is a string', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const stored = makeIntent(owner, { sourceRevision: '1' });
    const changed = makeIntent(owner, { sourceRevision: 2 });
    const fixture = createRepository([materialize(owner, stored, 'succeeded')]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_005_000,
      operationIdFactory: () => 'operation:terminal-serialized-revision-changed',
    });

    const receipt = await port.reconcile(owner, [changed]);

    expect(receipt).toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect(fixture.current()[0]?.status).toBe('succeeded');
    expect(fixture.current()[1]).toMatchObject({ status: 'pending', sourceRevision: 2 });
  });

  it('stamps the default cloud execution domain once and never flaps on re-reconcile', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const fixture = createRepository([]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_006_000,
      operationIdFactory: () => 'operation:execution-domain',
    });

    await port.reconcile(owner, [makeIntent(owner)]);
    expect(fixture.current()[0]?.observability.tags).toEqual(['routine', 'execution-domain:cloud']);

    const second = await port.reconcile(owner, [makeIntent(owner)]);
    expect(second).toMatchObject({ createdCount: 0, updatedCount: 0, unchangedCount: 1 });
  });

  it('preserves a projector-declared local execution domain', async () => {
    const owner = { identityId: 'identity-1', type: 'routine.routine', id: 'routine-1' };
    const fixture = createRepository([]);
    const port = createScheduledInvocationSchedulingPort(fixture.repository, {
      now: () => 1_800_000_007_000,
      operationIdFactory: () => 'operation:execution-domain-local',
    });

    await port.reconcile(owner, [
      makeIntent(owner, { observability: { name: 'Routine', tags: ['execution-domain:local'] } }),
    ]);

    expect(fixture.current()[0]?.observability.tags).toEqual(['execution-domain:local']);
  });
});
