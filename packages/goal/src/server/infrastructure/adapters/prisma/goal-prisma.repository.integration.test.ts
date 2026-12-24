import { createGoalPrismaPageQuery } from '../../prisma';
import { SearchGoalPageUseCase } from '../../../application/use-cases/queries/search-goal-page.use-case';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@memoflow/database';
import { IdentityId } from '@memoflow/utils/domain';
import { createTimeContext } from '@memoflow/time';
import { requireYmd } from '@memoflow/shared-primitives';
import { Goal } from '../../../domain/aggregates/goal';
import { GoalLabelOwnershipError, GoalPolicy, GoalReminderConfig } from '../../../domain';
import { DeleteGoalKeyResultUseCase } from '../../../application/use-cases/commands/delete-goal-key-result.use-case';
import { DeleteGoalReviewUseCase } from '../../../application/use-cases/commands/delete-goal-review.use-case';
import { GoalPrismaRepository } from './goal-prisma.repository';
import { PrismaGoalDeletionTransactionRunner } from './prisma-goal-deletion-transaction-runner';
import {
  cleanAll,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '../../../../__tests__/integration-helpers';

function createIntegrationGoal(identityId: string) {
  const goal = Goal.create({
    identityId: identityId as IdentityId,
    name: 'Harden AI Oracle',
    summary: 'Turn persistence tests into a reliable oracle',
    start: { kind: 'quarter', year: 2026, quarter: 2 },
    target: { kind: 'quarter', year: 2026, quarter: 2 },
    reminderConfig: GoalReminderConfig.create({
      enabled: true,
      triggers: [
        { type: 'RemainingDays', value: 7, enabled: true },
        { type: 'ProgressPercentage', value: 50, enabled: false },
      ],
    }),
  });

  const keyResult = goal.createAndAddKeyResult({
    title: 'Add first DB oracle',
    description: 'Persist repository state and relations',
    aggregationMethod: 'Last',
    targetValue: 10,
    currentValue: 4,
    unit: 'tests',
    weight: 3,
  });

  goal.createAndAddReview({
    reflection: 'The first persistence oracle is in place.',
    challenges: 'Need more frontend oracle depth',
    adjustments: 'Expand boundary tests',
    systemContext: {
      signals: [],
      windowStartAt: Date.UTC(2026, 3, 1),
      windowEndAt: Date.UTC(2026, 3, 8),
      overallProgress: { startPercentage: 20, endPercentage: 40, deltaPercentage: 20 },
      keyResults: [],
      summary: { recordCount: 1, manualRecordCount: 1, taskContributionCount: 0 },
    },
  });
  goal.recordWeightSnapshot(String(keyResult.id), 2, 3, 'Manual', identityId, 'scope changed');

  return goal;
}

describe('GoalPrismaRepository integration', () => {
  afterAll(async () => {
    await cleanAll();
    await disconnectPrisma();
  });

  beforeEach(async () => {
    await cleanAll();
  });

  it('pages equal timestamps in the database without exposing another identity', async () => {
    const identityA = IdentityId.generate();
    const identityB = IdentityId.generate();
    await seedAccount({ id: identityA });
    await seedAccount({ id: identityB });
    const db = await getPrisma();
    const repository = new GoalPrismaRepository(db);
    for (let index = 0; index < 3; index++) await repository.save(createIntegrationGoal(identityA));
    await repository.save(createIntegrationGoal(identityB));
    await db.goal.updateMany({
      where: { identityId: String(identityA) },
      data: { createdAt: new Date('2026-10-07T00:00:00Z'), name: 'Work_% literal' },
    });
    const query = new SearchGoalPageUseCase(repository);
    const first = await query.execute(String(identityA), { query: 'work_%', limit: 2 });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('First page failed');
    expect(first.data.items).toHaveLength(2);
    expect(first.data.items.every((item) => item.identityId === String(identityA))).toBe(true);
    expect(first.data.hasMore).toBe(true);
    expect(first.data.next).not.toBeNull();
    const second = await query.execute(String(identityA), {
      query: 'work_%',
      limit: 2,
      after: first.data.next,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('Second page failed');
    expect(second.data.items).toHaveLength(1);
    expect(second.data.hasMore).toBe(false);
    expect(new Set([...first.data.items, ...second.data.items].map((item) => item.id)).size).toBe(
      3,
    );
    expect(
      first.data.items.every((item) => item.reviews === null || item.reviews.length === 0),
    ).toBe(true);
  });

  it('rejects oversized child collections and fields using owner database preflight', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const repository = new GoalPrismaRepository(prisma);
    const goal = createIntegrationGoal(identityId);
    await repository.save(goal);
    await prisma.keyResult.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        id: `IKeyResultId_00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        identityId: String(identityId),
        goalId: String(goal.id),
        title: 'legacy child',
        aggregationMethod: 'Last',
        targetValue: 10,
      })),
    });
    const query = createGoalPrismaPageQuery(prisma);
    expect(await query.getGoal(String(identityId), String(goal.id))).toMatchObject({
      ok: false,
      error: { code: 'RESPONSE_TOO_LARGE' },
    });
    await prisma.keyResult.deleteMany({
      where: { goalId: String(goal.id), title: 'legacy child' },
    });
    await prisma.keyResult.updateMany({
      where: { goalId: String(goal.id) },
      data: { title: 'x'.repeat(4097) },
    });
    expect(await query.getGoal(String(identityId), String(goal.id))).toMatchObject({
      ok: false,
      error: { code: 'RESPONSE_TOO_LARGE' },
    });
  });

  it('cancels a lock-blocked hosted read in PostgreSQL and releases its query resources', async () => {
    let unlock!: () => void;
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE goals IN ACCESS EXCLUSIVE MODE`;
        locked();
        await release;
      },
      { timeout: 5000 },
    );
    await ready;
    try {
      const result = await createGoalPrismaPageQuery(prisma).searchGoalPage(
        'deadline-owner',
        { limit: 1 },
        {
          deadlineAt: Date.now() + 150,
          signal: new AbortController().signal,
        },
      );
      expect(result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
      const [active] = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid()
          AND state = 'active' AND wait_event_type = 'Lock' AND query LIKE '%goals%'
      `;
      expect(Number(active.count)).toBe(0);
    } finally {
      unlock();
      await holder;
    }
    expect(
      await createGoalPrismaPageQuery(prisma).searchGoalPage('deadline-owner', { limit: 1 }),
    ).toMatchObject({ ok: true, data: { items: [] } });
  });

  it('persists and reloads goal children, enum state, JSON config, and nullable fields', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });

    const prisma = await getPrisma();
    const repository = new GoalPrismaRepository(prisma);
    const goal = createIntegrationGoal(identityId);

    await repository.save(goal);

    const row = await prisma.goal.findUnique({
      where: { id: String(goal.id) },
      include: {
        keyResults: true,
        reviews: true,
        keyResultWeightSnapshots: true,
      },
    });
    const loaded = await repository.findByIdForIdentity(String(identityId), String(goal.id), {
      includeChildren: true,
    });

    expect(row).not.toBeNull();
    expect(row?.reminderConfig).toContain('RemainingDays');
    expect(row?.keyResults).toHaveLength(1);
    expect(row?.reviews).toHaveLength(1);
    expect(row?.keyResultWeightSnapshots).toHaveLength(1);

    expect(loaded).not.toBeNull();
    expect(loaded?.identityId).toBe(identityId);
    expect(row?.startKind).toBe('quarter');
    expect(row?.startDate).toBe('2026-04-01');
    expect(row?.targetKind).toBe('quarter');
    expect(row?.targetEndDate).toBe('2026-06-30');
    expect(loaded?.start).toEqual({ kind: 'quarter', year: 2026, quarter: 2 });
    expect(loaded?.target).toEqual({ kind: 'quarter', year: 2026, quarter: 2 });
    expect('importance' in (loaded as object)).toBe(false);
    expect(loaded?.reminderConfig?.enabled).toBe(true);
    expect(loaded?.reminderConfig?.triggers).toHaveLength(2);
    expect(loaded?.keyResults).toHaveLength(1);
    expect(loaded?.goalReviews).toHaveLength(1);
    expect(loaded?.goalReviews[0]?.reflection).toBe('The first persistence oracle is in place.');
    expect(loaded?.goalReviews[0]?.systemContext.overallProgress.endPercentage).toBe(40);
    expect(loaded?.weightSnapshots).toHaveLength(1);
    expect(loaded?.keyResults[0]?.progress.targetValue).toBe(10);
    expect(loaded?.calculateProgress()).toBe(40);
  });

  it('persists shared Goal labels, returns labels[] and filters with strict AND + identity isolation', async () => {
    const identityId = IdentityId.generate();
    const otherIdentityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    await seedAccount({ id: otherIdentityId });
    const prisma = await getPrisma();
    const repository = new GoalPrismaRepository(prisma);

    const goal = createIntegrationGoal(identityId);
    const second = Goal.create({
      identityId: identityId as IdentityId,
      name: 'Only work label',
      summary: null,
      start: null,
      target: null,
      reminderConfig: null,
    });
    await repository.save(goal);
    await repository.save(second);

    const work = await prisma.label.create({
      data: {
        id: `label-work-${Date.now()}`,
        identityId,
        name: '#工作',
        normalizedName: '#工作',
      },
    });
    const ai = await prisma.label.create({
      data: {
        id: `label-ai-${Date.now()}`,
        identityId,
        name: '#AI',
        normalizedName: '#ai',
      },
    });
    const foreign = await prisma.label.create({
      data: {
        id: `label-foreign-${Date.now()}`,
        identityId: otherIdentityId,
        name: '#Foreign',
        normalizedName: '#foreign',
      },
    });

    await repository.replaceLabels(identityId, String(goal.id), [work.id, ai.id]);
    await repository.replaceLabels(identityId, String(second.id), [work.id]);

    const loaded = await repository.findByIdForIdentity(identityId, String(goal.id), {
      includeChildren: true,
    });
    expect(loaded?.labels.map((label) => label.id).sort()).toEqual([ai.id, work.id].sort());

    const both = await repository.findByIdentityId(identityId, {
      includeChildren: false,
      labelIdsAll: [work.id, ai.id],
    });
    expect(both.map((candidate) => String(candidate.id))).toEqual([String(goal.id)]);

    await expect(
      repository.replaceLabels(identityId, String(goal.id), [foreign.id]),
    ).rejects.toBeInstanceOf(GoalLabelOwnershipError);
  });

  it('lists goals by identity without leaking other accounts', async () => {
    const identityId = IdentityId.generate();
    const otherIdentityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    await seedAccount({ id: otherIdentityId });

    const prisma = await getPrisma();
    const repository = new GoalPrismaRepository(prisma);

    const firstGoal = createIntegrationGoal(identityId);
    const secondGoal = Goal.create({
      identityId: identityId as IdentityId,
      name: 'Keep default E2E small',
      summary: null,
      start: null,
      target: null,
      reminderConfig: null,
    });
    const foreignGoal = Goal.create({
      identityId: otherIdentityId as IdentityId,
      name: 'Foreign goal',
      summary: null,
      start: null,
      target: null,
      reminderConfig: null,
    });

    await repository.save(firstGoal);
    await repository.save(secondGoal);
    await repository.save(foreignGoal);

    const goals = await repository.findByIdentityId(identityId, { includeChildren: true });

    expect(goals).toHaveLength(2);
    expect(goals.map((goal) => goal.name)).toEqual(
      expect.arrayContaining(['Harden AI Oracle', 'Keep default E2E small']),
    );
    expect(goals.every((goal) => goal.identityId === identityId)).toBe(true);
  });

  it('does not erase a linked plan or its occurrences when removing a key result through the normal goal command', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const db = await getPrisma();
    const repository = new GoalPrismaRepository(db);
    const goal = createIntegrationGoal(identityId);
    await repository.save(goal);
    const goalId = String(goal.id);
    const keyResultId = String(goal.keyResults[0]!.id);
    const planId = 'linked-plan';
    const owner = String(identityId);
    await db.taskPlan.create({
      data: {
        id: planId,
        identityId: owner,
        goalId,
        keyResultId,
        name: 'Retain this plan',
        status: 'Active',
        schedule: {},
      },
    });
    await db.taskOccurrence.create({
      data: {
        id: 'linked-occurrence',
        identityId: owner,
        planId,
        occurrenceKey: '2026-12-01',
        scheduleDate: '2026-12-01',
        scheduleTiming: '{}',
        status: 'Pending',
      },
    });

    const remove = new DeleteGoalKeyResultUseCase(repository, new GoalPolicy());
    await expect(remove.execute(goalId, owner, keyResultId, goal.version)).rejects.toThrow();
    expect(await db.goal.findUnique({ where: { id: goalId } })).toMatchObject({
      version: goal.version,
    });
    expect(
      await db.keyResult.count({ where: { id: keyResultId, goalId, identityId: owner } }),
    ).toBe(1);
    expect(
      await db.taskPlan.count({ where: { id: planId, identityId: owner, goalId, keyResultId } }),
    ).toBe(1);
    expect(
      await db.taskOccurrence.count({
        where: { id: 'linked-occurrence', identityId: owner, planId },
      }),
    ).toBe(1);
  });

  it('clears the last key result from persistence when the aggregate deletes it', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const prisma = await getPrisma();
    const repository = new GoalPrismaRepository(prisma);
    const goal = createIntegrationGoal(identityId);
    await repository.save(goal);
    expect(await prisma.keyResult.count({ where: { goalId: String(goal.id) } })).toBe(1);

    const useCase = new DeleteGoalKeyResultUseCase(repository, new GoalPolicy());
    const result = await useCase.execute(
      String(goal.id),
      String(identityId),
      String(goal.keyResults[0]!.id),
      goal.version,
    );

    expect(result.ok).toBe(true);
    expect(await prisma.keyResult.count({ where: { goalId: String(goal.id) } })).toBe(0);
    expect(await prisma.goal.count({ where: { id: String(goal.id) } })).toBe(1);
  });

  it('clears the last goal review from persistence when the aggregate deletes it', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const prisma = await getPrisma();
    const repository = new GoalPrismaRepository(prisma);
    const goal = createIntegrationGoal(identityId);
    await repository.save(goal);
    expect(await prisma.goalReview.count({ where: { goalId: String(goal.id) } })).toBe(1);

    const useCase = new DeleteGoalReviewUseCase(repository, new GoalPolicy());
    const result = await useCase.execute(
      String(goal.id),
      String(identityId),
      String(goal.goalReviews[0]!.id),
      goal.version,
    );

    expect(result.ok).toBe(true);
    expect(await prisma.goalReview.count({ where: { goalId: String(goal.id) } })).toBe(0);
    expect(await prisma.goal.count({ where: { id: String(goal.id) } })).toBe(1);
  });
});

describe('Goal durable completion receipt idempotency (W4 P1-3)', () => {
  const identityId = `IdentityId_receipt_${Date.now()}`;
  let goalId: string;

  beforeEach(async () => {
    await prisma.cloudAuthUser
      .create({
        data: {
          id: identityId,
          email: `${identityId}@example.com`,
          name: 'Receipt Test User',
          emailVerified: true,
        },
      })
      .catch(() => undefined);
    await prisma.account.upsert({
      where: { id: identityId },
      update: {},
      create: {
        id: identityId,
        status: 'Active',
        profile: {},
      },
    });
    goalId = `goal-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    await prisma.goal.create({
      data: {
        id: goalId,
        identityId,
        name: 'Receipt Idempotency Goal',
        summary: 'W4 receipt persistence evidence',
        status: 'InProgress',
        version: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  });

  it('repeat completion writes the durable receipt only once (idempotency key persisted)', async () => {
    const { PrismaGoalWriteTransactionRunner } =
      await import('./prisma-goal-write-transaction-runner');
    const { GoalPrismaRepository } = await import('./goal-prisma.repository');
    const { CompleteGoalUseCase } =
      await import('../../../application/use-cases/commands/complete-goal.use-case');
    const { GoalPolicy } = await import('../../../domain');

    const repository = new GoalPrismaRepository(prisma);
    const runner = new PrismaGoalWriteTransactionRunner(prisma);
    const useCase = new CompleteGoalUseCase(repository, new GoalPolicy(), runner);

    const first = await useCase.execute(goalId, identityId, 1);
    expect(first.ok).toBe(true);

    const second = await useCase.execute(goalId, identityId, 1);
    expect(second.ok).toBe(true);

    // Persistence evidence: exactly ONE durable outbox row for this idempotency key
    const key = `v1:${identityId.length}:${identityId}:4:goal:${`completed:${goalId}`.length}:completed:${goalId}`;
    const rows = await prisma.outboxMessage.findMany({
      where: { idempotencyKey: key },
    });
    expect(rows).toHaveLength(1);

    const keyRows = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS c FROM reliable_outbox_messages WHERE idempotency_key = $1`,
      key,
    );
    expect((keyRows as { c: number }[])[0].c).toBe(1);
  });

  it('repeat archiving writes the durable receipt only once (archive symmetric path)', async () => {
    const { PrismaGoalWriteTransactionRunner } =
      await import('./prisma-goal-write-transaction-runner');
    const { GoalPrismaRepository } = await import('./goal-prisma.repository');
    const { ArchiveGoalUseCase } =
      await import('../../../application/use-cases/commands/archive-goal.use-case');
    const { GoalPolicy } = await import('../../../domain');

    const repository = new GoalPrismaRepository(prisma);
    const runner = new PrismaGoalWriteTransactionRunner(prisma);
    const useCase = new ArchiveGoalUseCase(repository, new GoalPolicy(), runner);

    const first = await useCase.execute(goalId, identityId, 1);
    expect(first.ok).toBe(true);

    const second = await useCase.execute(goalId, identityId, 1);
    expect(second.ok).toBe(true);

    const key = `v1:${identityId.length}:${identityId}:4:goal:${`archived:${goalId}`.length}:archived:${goalId}`;
    const rows = await prisma.outboxMessage.findMany({
      where: { idempotencyKey: key },
    });
    expect(rows).toHaveLength(1);
  });

  it('receipt failure rolls back goal CAS save in transaction', async () => {
    const { PrismaGoalWriteTransactionRunner } =
      await import('./prisma-goal-write-transaction-runner');
    const { GoalPrismaRepository } = await import('./goal-prisma.repository');
    const { CompleteGoalUseCase } =
      await import('../../../application/use-cases/commands/complete-goal.use-case');
    const { GoalPolicy } = await import('../../../domain');

    const repository = new GoalPrismaRepository(prisma);
    const runner = new PrismaGoalWriteTransactionRunner(prisma);
    const useCase = new CompleteGoalUseCase(repository, new GoalPolicy(), runner);

    // Mock recordGoalCompletionReceipt inside runner to throw error
    const failingRunner: typeof runner = {
      run: async (work) => {
        return runner.run(async (ctx) => {
          await work({
            ...ctx,
            recordGoalCompletionReceipt: async () => {
              throw new Error('Simulated receipt write failure');
            },
          });
        });
      },
    };

    const failingUseCase = new CompleteGoalUseCase(repository, new GoalPolicy(), failingRunner);

    await expect(failingUseCase.execute(goalId, identityId, 1)).rejects.toThrow(
      'Simulated receipt write failure',
    );

    // Assert goal was NOT updated in DB (remains InProgress)
    const goalInDb = await prisma.goal.findUnique({ where: { id: goalId } });
    expect(goalInDb?.status).toBe('InProgress');
    expect(goalInDb?.completedAt).toBeNull();
  });
});

describe('GoalApiModule.register() lifecycle (W4 P2-1)', () => {
  it('registers routes and starts the module with the host-injected Task binding port', async () => {
    const { Router } = await import('express');
    const { createGoalApiModule } = await import('../../../../api/module');
    const { createGoalPrismaRepositories } = await import('../../prisma');
    const { createGoalModule } = await import('../../goal.module');
    const { createGoalEventListenersRuntime, createGoalRuntimeContribution } =
      await import('../../runtime');

    const repositories = createGoalPrismaRepositories(prisma);
    const listenerRuntime = createGoalEventListenersRuntime({
      goalRepository: repositories.goalRepository,
      goalRecordRepository: repositories.goalRecordRepository,
      goalWriteTransactionRunner: repositories.goalWriteTransactionRunner,
    });
    const instance = createGoalModule({
      ...repositories,
      goalDeletionTransactionRunner: new PrismaGoalDeletionTransactionRunner(prisma, () => ({
        unlinkAllForGoal: async () => 0,
      })),
      taskBindingReadPort: {
        checkActiveTaskBindings: async () => ({
          hasActiveBindings: false,
          activeCount: 0,
          activeBindings: [],
        }),
      },
      userTimeContextPort: {
        getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
      },
      runtimeContributions: [createGoalRuntimeContribution(), listenerRuntime],
    });
    const module = createGoalApiModule({ instance });

    const router = Router();

    await expect(
      module.register({
        router,
        middleware: {
          auth: (() => undefined) as never,
          requireRole: () => (() => undefined) as never,
        },
      } as never),
    ).resolves.toBeUndefined();

    // Routes were actually registered on the shared router
    const routeCount = router.stack.length;
    expect(routeCount).toBeGreaterThan(0);

    await module.destroy();
  });
});
