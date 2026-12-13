import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PowerSyncDatabase } from '@powersync/node';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import type { ScheduledIntent, SchedulingOwner } from '@memoflow/schedule-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchedulingKey } from '../../../../../scheduling';
import { createScheduledInvocationSchedulingPort } from '../../../scheduling/scheduled-invocation-scheduling.adapter';
import { PowerSyncScheduledInvocationRepository } from '../scheduled-invocation-powersync.repository';

let db: PowerSyncDatabase;
let directory: string;

const owner: SchedulingOwner = {
  identityId: 'identity-1',
  type: 'routine.routine',
  id: 'routine-1',
};
const schedulingKey = buildSchedulingKey(owner.type, owner.id, 'occurrence-1');
const runAt = Date.parse('2026-10-25T12:00:00.000Z');

const intent: ScheduledIntent = {
  schedulingKey,
  handlerKey: 'routine.wallclock.fire',
  runAt,
  payloadVersion: 1,
  payload: { occurrenceId: 'occurrence-1' },
  sourceRevision: 1,
  retryPolicy: {
    enabled: true,
    maxRetries: 3,
    initialDelayMs: 5_000,
    maxDelayMs: 60_000,
    backoffMultiplier: 2,
  },
  priority: 'normal',
  timeoutMs: null,
  observability: { name: 'Routine', tags: ['routine'] },
};

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-scheduler-reconcile-'));
  db = new PowerSyncDatabase({
    schema: PowerSyncAppSchema,
    database: { dbFilename: path.join(directory, 'test.db') },
  });
  await db.waitForReady();
});

afterEach(async () => {
  await db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function insertTerminalRow(timestamps: {
  runAt: string;
  nextAttemptAt: string | null;
  claimExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}): Promise<void> {
  await db.execute(
    `INSERT INTO scheduled_invocations (
      id, identity_id, owner_type, owner_id, scheduling_key, handler_key, payload_version, payload,
      run_at, source_revision, retry_enabled, max_retries, initial_delay_ms, max_delay_ms,
      backoff_multiplier, priority, timeout_ms, status, attempt_count, next_attempt_at,
      claim_token, claim_expires_at, fencing_token, name, tags, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'invocation-1',
      owner.identityId,
      owner.type,
      owner.id,
      schedulingKey,
      intent.handlerKey,
      intent.payloadVersion,
      JSON.stringify(intent.payload),
      timestamps.runAt,
      '1',
      1,
      3,
      5_000,
      60_000,
      2,
      'normal',
      null,
      'dead_letter',
      4,
      timestamps.nextAttemptAt,
      null,
      timestamps.claimExpiresAt,
      4,
      'Routine',
      JSON.stringify(['routine']),
      timestamps.createdAt,
      timestamps.updatedAt,
    ],
  );
}

async function reconcile() {
  const repository = new PowerSyncScheduledInvocationRepository(db);
  const port = createScheduledInvocationSchedulingPort(repository, {
    now: () => runAt,
    operationIdFactory: () => 'operation:reconcile-731',
  });
  return port.reconcile(owner, [intent]);
}

describe('scheduling reconcile over cloud-synced PowerSync rows (#731)', () => {
  it.each(['pending', 'retry_wait'] as const)(
    'restart compensation keeps a valid overdue %s reminder executable and supersedes cancellation',
    async (status) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(runAt - 1_000);
        const repository = new PowerSyncScheduledInvocationRepository(db);
        const port = createScheduledInvocationSchedulingPort(repository);
        const initial = { owner, desired: [intent] };
        expect(initial.desired).toHaveLength(1);
        await port.reconcile(initial.owner, initial.desired);
        const [row] = await repository.findByOwner(initial.owner);
        if (status === 'retry_wait') {
          await repository.save({ ...row!, status, attemptCount: 1, nextAttemptAt: runAt + 5_000 });
        }
        vi.setSystemTime(runAt + 10_000);
        const repaired = { owner, desired: [{ ...intent }] };
        expect(await port.reconcile(repaired.owner, repaired.desired)).toMatchObject({
          deletedCount: 0,
          unchangedCount: 1,
        });
        expect(await repository.findById(row!.id)).toMatchObject({ status });
        const claimed = await repository.claimAndStart({
          invocationId: row!.id,
          identityId: owner.identityId,
          claimToken: 'restored',
          claimExpiresAt: runAt + 70_000,
          now: Date.now(),
        });
        expect(claimed).not.toBeNull();
        expect(
          await repository.completeAttempt({
            invocationId: row!.id,
            identityId: owner.identityId,
            claimToken: 'restored',
            fencingToken: claimed!.invocation.fencingToken,
            attemptNumber: claimed!.attempt.attemptNumber,
            outcome: 'succeeded',
            status: 'succeeded',
            nextAttemptAt: null,
            finishedAt: Date.now(),
          }),
        ).toBe(true);
        // Terminal history is immutable (audit 09): cancelling the desired
        // set must not rewrite a succeeded delivery to superseded.
        const cancelled = { owner, desired: [] };
        expect(await port.reconcile(cancelled.owner, cancelled.desired)).toMatchObject({
          deletedCount: 0,
        });
        expect(await repository.findById(row!.id)).toMatchObject({ status: 'succeeded' });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['succeeded', 'skipped'] as const)(
    'rejects old %s completion after a running reminder is rescheduled',
    async (outcome) => {
      const repository = new PowerSyncScheduledInvocationRepository(db);
      const port = createScheduledInvocationSchedulingPort(repository, { now: () => runAt });
      await port.reconcile(owner, [intent]);
      const [row] = await repository.findByOwner(owner);
      const oldClaim = await repository.claimAndStart({
        invocationId: row!.id,
        identityId: owner.identityId,
        claimToken: 'old',
        claimExpiresAt: runAt + 60_000,
        now: runAt,
      });
      expect(oldClaim).not.toBeNull();
      expect(await port.reconcile(owner, [intent])).toMatchObject({ unchangedCount: 1 });
      expect(await repository.findById(row!.id)).toMatchObject({
        status: 'running',
        claimToken: 'old',
      });
      const changed = {
        ...intent,
        runAt: runAt + 120_000,
        sourceRevision: 2,
        payload: { changed: true },
      };
      await port.reconcile(owner, [changed]);
      const completeOld = () =>
        repository.completeAttempt({
          invocationId: row!.id,
          identityId: owner.identityId,
          claimToken: 'old',
          fencingToken: oldClaim!.invocation.fencingToken,
          attemptNumber: oldClaim!.attempt.attemptNumber,
          outcome,
          status: outcome,
          nextAttemptAt: null,
          finishedAt: runAt + 1_000,
        });
      expect(await completeOld()).toBe(false);
      expect(await repository.findById(row!.id)).toMatchObject({
        status: 'pending',
        runAt: changed.runAt,
        claimToken: null,
      });
      expect(await port.reconcile(owner, [changed])).toMatchObject({ unchangedCount: 1 });
      expect(
        await repository.claimAndStart({
          invocationId: row!.id,
          identityId: owner.identityId,
          claimToken: 'early',
          claimExpiresAt: changed.runAt + 60_000,
          now: changed.runAt - 1,
        }),
      ).toBeNull();
      const next = await repository.claimAndStart({
        invocationId: row!.id,
        identityId: owner.identityId,
        claimToken: 'new',
        claimExpiresAt: changed.runAt + 60_000,
        now: changed.runAt,
      });
      expect(next).not.toBeNull();
      expect(await completeOld()).toBe(false);
      expect(
        await repository.completeAttempt({
          invocationId: row!.id,
          identityId: owner.identityId,
          claimToken: 'new',
          fencingToken: next!.invocation.fencingToken,
          attemptNumber: next!.attempt.attemptNumber,
          outcome: 'succeeded',
          status: 'succeeded',
          nextAttemptAt: null,
          finishedAt: changed.runAt + 1,
        }),
      ).toBe(true);
    },
  );

  it('leaves a 6-digit Z-suffixed terminal row unchanged when only serialization differs', async () => {
    await insertTerminalRow({
      runAt: '2026-10-25T12:00:00.000000Z',
      nextAttemptAt: null,
      claimExpiresAt: null,
      createdAt: '2026-10-25T11:59:59.000000Z',
      updatedAt: '2026-10-25T11:59:58.000000Z',
    });

    const receipt = await reconcile();

    expect(receipt).toMatchObject({
      status: 'succeeded',
      desiredCount: 1,
      createdCount: 0,
      updatedCount: 0,
      deletedCount: 0,
      unchangedCount: 1,
    });
    expect(
      await db.get('SELECT status FROM scheduled_invocations WHERE id = ?', ['invocation-1']),
    ).toEqual({ status: 'dead_letter' });
  });

  it('leaves a locally written Z-suffixed terminal row unchanged', async () => {
    await insertTerminalRow({
      runAt: '2026-10-25T12:00:00.000Z',
      nextAttemptAt: null,
      claimExpiresAt: null,
      createdAt: '2026-10-25T11:59:59.000Z',
      updatedAt: '2026-10-25T11:59:58.000Z',
    });

    const receipt = await reconcile();

    expect(receipt).toMatchObject({ status: 'succeeded', unchangedCount: 1 });
  });

  it('reissues a new key when the persisted revision value really changed', async () => {
    await insertTerminalRow({
      runAt: '2026-10-25T12:00:00.000000Z',
      nextAttemptAt: null,
      claimExpiresAt: null,
      createdAt: '2026-10-25T11:59:59.000000Z',
      updatedAt: '2026-10-25T11:59:58.000000Z',
    });
    await db.execute('UPDATE scheduled_invocations SET source_revision = ? WHERE id = ?', [
      '2',
      'invocation-1',
    ]);

    const receipt = await reconcile();

    expect(receipt).toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect(
      await db.getAll<{ id: string; scheduling_key: string; status: string }>(
        'SELECT id, scheduling_key, status FROM scheduled_invocations ORDER BY status',
      ),
    ).toEqual([
      { id: 'invocation-1', scheduling_key: schedulingKey, status: 'dead_letter' },
      {
        id: expect.any(String),
        scheduling_key: expect.stringContaining(':reissue:'),
        status: 'pending',
      },
    ]);
  });
});

it('uploads the observed intent and lease with desktop retirement and re-arm', async () => {
  const port = createScheduledInvocationSchedulingPort(
    new PowerSyncScheduledInvocationRepository(db),
  );
  await port.reconcile(owner, [intent]);
  await (await db.getNextCrudTransaction())!.complete();
  await port.removeOwner(owner);
  const retirement = (await db.getNextCrudTransaction())!;
  expect(retirement.crud.map((entry) => entry.toJSON())).toContainEqual(
    expect.objectContaining({
      op: 'PATCH',
      type: 'scheduled_invocations',
      data: expect.objectContaining({ status: 'superseded', fencing_token: 1 }),
      old: expect.objectContaining({
        status: 'pending',
        fencing_token: 0,
        attempt_count: 0,
        run_at: new Date(runAt).toISOString(),
        source_revision: '1',
      }),
    }),
  );
  await retirement.complete();
  await port.reconcile(owner, [intent]);
  expect((await db.getNextCrudTransaction())!.crud.map((entry) => entry.toJSON())).toContainEqual(
    expect.objectContaining({
      op: 'PATCH',
      type: 'scheduled_invocations',
      data: expect.objectContaining({ status: 'pending' }),
      old: expect.objectContaining({ status: 'superseded', fencing_token: 1 }),
    }),
  );
});

it('pairs each local execution transition and attempt in the original upload transaction', async () => {
  const repository = new PowerSyncScheduledInvocationRepository(db);
  await createScheduledInvocationSchedulingPort(repository).reconcile(owner, [
    { ...intent, observability: { tags: ['execution-domain:local'] } },
  ]);
  const [row] = await repository.findByOwner(owner);
  await (await db.getNextCrudTransaction())!.complete();
  const claim = { identityId: owner.identityId, invocationId: row!.id, claimToken: 'worker' };
  const started = await repository.claimAndStart({
    ...claim,
    now: runAt,
    claimExpiresAt: runAt + 30000,
  });
  const start = (await db.getNextCrudTransaction())!;
  const lease = { claim_token: 'worker', fencing_token: 1 };
  expect(start.crud.map((entry) => entry.toJSON())).toMatchObject([
    {
      type: 'scheduled_invocations',
      op: 'PATCH',
      old: { status: 'pending', fencing_token: 0 },
      data: {
        ...lease,
        status: 'running',
        attempt_count: 1,
        claim_expires_at: new Date(runAt + 30000).toISOString(),
      },
    },
    {
      type: 'invocation_attempts',
      id: started!.attempt.id,
      op: 'PUT',
      data: { ...lease, invocation_id: row!.id, attempt_number: 1 },
    },
  ]);
  await start.complete();
  await repository.completeAttempt({
    ...claim,
    attemptNumber: 1,
    fencingToken: 1,
    finishedAt: runAt + 1000,
    outcome: 'succeeded',
    status: 'succeeded',
    nextAttemptAt: null,
  });
  const finish = (await db.getNextCrudTransaction())!;
  expect(finish.crud.map((entry) => entry.toJSON())).toMatchObject([
    {
      type: 'scheduled_invocations',
      op: 'PATCH',
      old: { ...lease, status: 'running', attempt_count: 1 },
      data: { status: 'succeeded' },
    },
    {
      type: 'invocation_attempts',
      id: started!.attempt.id,
      op: 'PATCH',
      data: { outcome: 'succeeded', finished_at: new Date(runAt + 1000).toISOString() },
    },
  ]);
});
