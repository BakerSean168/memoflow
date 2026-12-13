import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { IdentityId } from '@memoflow/utils/domain';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import { ok } from '@memoflow/transport-contracts/result';
import { TaskGoalBindingTrigger, TaskPlanScheduleKind } from '@memoflow/task-contracts';
import { eventBus } from '@memoflow/utils/domain';
import { TaskPlan } from '../../../domain/aggregates/task-plan';
import { TaskOccurrence } from '../../../domain/aggregates/task-occurrence';
import {
  canonicalTaskOccurrenceScheduleForTest,
  canonicalTaskPlanScheduleForTest,
  aDailyRecurrence,
  anAllDayTiming,
  TASK_TEST_TIME_CONTEXT,
  TASK_TEST_USER_TIME_CONTEXT_PORT,
} from '../../../../testing';
import { createTaskPrismaModule } from '../../prisma';
import {
  cleanTaskTables,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '../../../../__tests__/integration-helpers';
import { PrismaTaskWriteTransactionRunner } from './prisma-task-write-transaction-runner';
import { TaskOccurrencePrismaRepository } from './task-occurrence-prisma.repository';
import { TaskPlanPrismaRepository } from './task-plan-prisma.repository';
import { TaskOccurrenceGenerationService } from '../../../domain/services';
import { createTaskOccurrenceMaintenanceRuntime } from '../../runtime/task-occurrence-maintenance-runtime';

const DAY_MS = 24 * 60 * 60 * 1000;

async function seedPlanWithPropagationStates() {
  const identityId = IdentityId.generate();
  await seedAccount({ id: identityId });

  const prisma = await getPrisma();
  const module = createTaskPrismaModule(prisma, {
    userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
  });
  const now = Date.now();
  const plan = TaskPlan.create({
    identityId,
    title: 'Propagation plan',
    schedule: canonicalTaskPlanScheduleForTest(
      TaskPlanScheduleKind.Recurring,
      now - 2 * DAY_MS,
      anAllDayTiming(),
      aDailyRecurrence(),
      TASK_TEST_TIME_CONTEXT,
    ),
    importance: ImportanceLevel.Moderate,
  });
  await module.taskPlanRepository.save(plan);

  const createInstance = (occurrenceDate: number) =>
    TaskOccurrence.create({
      planId: plan.id,
      identityId,
      scheduleSnapshot: canonicalTaskOccurrenceScheduleForTest(
        occurrenceDate,
        anAllDayTiming(),
        TASK_TEST_TIME_CONTEXT,
      ),
      importanceSnapshot: ImportanceLevel.Moderate,
    });
  const pastPending = createInstance(now - DAY_MS);
  const futurePending = createInstance(now + DAY_MS);
  const futureInProgress = createInstance(now + 2 * DAY_MS);
  futureInProgress.start();
  await module.taskOccurrenceRepository.saveMany([pastPending, futurePending, futureInProgress]);

  return {
    identityId,
    prisma,
    module,
    plan,
    pastPending,
    futurePending,
    futureInProgress,
  };
}

describe('PrismaTaskWriteTransactionRunner integration', () => {
  afterAll(async () => {
    await disconnectPrisma();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await cleanTaskTables();
  });

  it('publishes buffered domain events only after the transaction commits', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });

    const prisma = await getPrisma();
    const runner = new PrismaTaskWriteTransactionRunner(prisma);
    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    const plan = TaskPlan.create({
      identityId,
      title: 'Daily Review',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      ),
      importance: ImportanceLevel.Moderate,
    });

    let sentBeforeCommit = false;

    await runner.run(async ({ planRepository }) => {
      await planRepository.save(plan);
      sentBeforeCommit = dispatchSpy.mock.calls.length > 0;
    });

    expect(sentBeforeCommit).toBe(false);
    // W5 metadata contract: the reliable delivery adapter passes envelope metadata
    // (aggregateId / occurredAt / optional idempotencyKey) as the 3rd arg.
    expect(dispatchSpy).toHaveBeenCalledWith(
      'task:created',
      expect.objectContaining({ planId: plan.id }),
      expect.objectContaining({
        aggregateId: expect.any(String),
        occurredAt: expect.any(Date),
      }),
    );

    const saved = await prisma.taskPlan.findUnique({
      where: { id: plan.id },
    });
    expect(saved).not.toBeNull();
  });

  it('rolls back createTaskPrismaModule writes and publishes nothing when occurrence persistence fails', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });

    const prisma = await getPrisma();
    const module = createTaskPrismaModule(prisma, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    });
    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    vi.spyOn(TaskOccurrencePrismaRepository.prototype, 'saveMany').mockRejectedValue(
      new Error('saveMany failed'),
    );

    const result = await module.api.createTaskPlan({
      identityId,
      name: 'Daily Review',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      ).toDTO(),
      importance: ImportanceLevel.Moderate,
    });

    expect(result).toBeErrorWithCode('INTERNAL_ERROR');
    expect(await prisma.taskPlan.count()).toBe(0);
    expect(await prisma.taskOccurrence.count()).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();

    module.dispose();
  });

  it('propagates plan updates only to future pending occurrences through the production module', async () => {
    vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    const { identityId, prisma, module, plan, pastPending, futurePending, futureInProgress } =
      await seedPlanWithPropagationStates();

    const result = await module.api.updateTaskPlan(String(plan.id), String(identityId), {
      name: 'Updated propagation plan',
      importance: ImportanceLevel.Important,
    });

    expect(result.ok).toBe(true);
    const savedTemplate = await prisma.taskPlan.findUniqueOrThrow({
      where: { id: String(plan.id) },
    });
    const savedInstances = await module.taskOccurrenceRepository.findByPlanId(
      String(plan.id),
      String(identityId),
    );
    const savedById = new Map(
      savedInstances.map((occurrence) => [String(occurrence.id), occurrence]),
    );

    expect(savedTemplate).toMatchObject({
      name: 'Updated propagation plan',
      importance: ImportanceLevel.Important,
    });
    expect(savedById.get(String(futurePending.id))?.importanceSnapshot).toBe(
      ImportanceLevel.Important,
    );
    expect(savedById.get(String(pastPending.id))?.importanceSnapshot).toBe(
      ImportanceLevel.Moderate,
    );
    expect(savedById.get(String(futureInProgress.id))).toMatchObject({
      importanceSnapshot: ImportanceLevel.Moderate,
      status: 'InProgress',
    });

    module.dispose();
  });

  it('rolls back future pending propagation when the plan write fails', async () => {
    vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    const { identityId, module, plan, futurePending } = await seedPlanWithPropagationStates();
    vi.spyOn(
      TaskPlanPrismaRepository.prototype as unknown as { persist: () => Promise<void> },
      'persist',
    ).mockRejectedValueOnce(new Error('plan persistence failed'));

    const result = await module.api.updateTaskPlan(String(plan.id), String(identityId), {
      name: 'Must roll back',
      importance: ImportanceLevel.Important,
    });

    expect(result).toBeErrorWithCode('INTERNAL_ERROR');
    const savedTemplate = await module.taskPlanRepository.findByIdForIdentity(
      String(identityId),
      String(plan.id),
    );
    const savedFuture = await module.taskOccurrenceRepository.findByIdForIdentity(
      String(identityId),
      String(futurePending.id),
    );
    expect(savedTemplate?.title).toBe('Propagation plan');
    expect(savedTemplate?.importance).toBe(ImportanceLevel.Moderate);
    expect(savedFuture?.importanceSnapshot).toBe(ImportanceLevel.Moderate);

    module.dispose();
  });

  it.each(['Fixed', 'Prompt'] as const)(
    'rolls back %s occurrence and outbox together when append fails',
    async (mode) => {
      const identityId = IdentityId.generate();
      await seedAccount({ id: identityId });
      const prisma = await getPrisma();

      // Seed the Goal + KeyResult rows required by the goal-binding FK.
      const goalId = `IGoalId_${randomUUID()}`;
      const keyResultId = `IKeyResultId_${randomUUID()}`;
      await prisma.goal.create({
        data: {
          id: goalId,
          identityId,
          name: 'Outbox Rollback Goal',
          status: 'InProgress',
        },
      });
      await prisma.keyResult.create({
        data: {
          id: keyResultId,
          identityId,
          goalId,
          title: 'KR',
          aggregationMethod: 'Sum',
          initialValue: 0,
          trackingBaseValue: 0,
          currentValue: 0,
          targetValue: 10,
          weight: 1,
        },
      });
      const module = createTaskPrismaModule(prisma, {
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        goalReadPort: {
          getKeyResultMeasurementContext: vi
            .fn()
            .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
        },
      });
      const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);

      const createSchedule = canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      );
      const createRes = await module.api.createTaskPlan({
        identityId,
        name: 'Goal Task',
        schedule: createSchedule.toDTO(),
        importance: ImportanceLevel.Moderate,
        goalBinding: {
          goalId,
          keyResultId,
          progressRule:
            mode === 'Prompt'
              ? { mode: 'Prompt', trigger: 'EachCompletion', suggestedValue: 99 }
              : { mode: 'Fixed', value: 1, trigger: TaskGoalBindingTrigger.EachCompletion },
        },
      });
      expect(createRes.ok).toBe(true);
      if (!createRes.ok) return;

      const occurrences = await module.taskOccurrenceRepository.findByPlanId(
        createRes.data.plan.id,
        identityId,
      );
      expect(occurrences.length).toBeGreaterThan(0);
      const occurrenceId = String(occurrences[0].id);

      dispatchSpy.mockClear();

      // Fail the outbox write INSIDE the transaction: the runner uses the tx-bound
      // client (not the top-level prisma), so wrap $transaction with a Proxy tx.
      const realTransaction = prisma.$transaction.bind(prisma);
      let injected = false;
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: unknown, opts?: unknown) => {
        return realTransaction(async (tx: any) => {
          if (!injected) {
            injected = true;
            const failingTx = new Proxy(tx, {
              get(target, prop) {
                if (prop === 'taskGoalOutbox') {
                  const outbox = target.taskGoalOutbox;
                  return new Proxy(outbox, {
                    get(t, p) {
                      if (p === 'createMany') {
                        return () => Promise.reject(new Error('Outbox write failure simulation'));
                      }
                      return (t as Record<string, unknown>)[p];
                    },
                  });
                }
                return (target as Record<string, unknown>)[prop];
              },
            });
            return (fn as (t: unknown) => Promise<unknown>)(failingTx);
          }
          return (fn as (t: unknown) => Promise<unknown>)(tx);
        });
      }) as never);

      const result = await module.api.completeTaskOccurrence(
        occurrenceId,
        identityId,
        mode === 'Prompt' ? { goalMeasurement: { value: -2, note: 'Measured' } } : undefined,
      );

      expect(result).toBeErrorWithCode('INTERNAL_ERROR');

      const instanceInDb = await prisma.taskOccurrence.findUnique({
        where: { id: occurrenceId },
      });
      expect(instanceInDb?.status).toBe('Pending');

      const outboxCount = await prisma.taskGoalOutbox.count({
        where: { taskOccurrenceId: occurrenceId },
      });
      expect(outboxCount).toBe(0);

      expect(dispatchSpy).not.toHaveBeenCalled();

      module.dispose();
    },
  );
  it.each([0, -2, undefined])(
    'commits Prompt completion and optional fact %s atomically',
    async (value) => {
      const mode = 'Prompt';
      const identityId = IdentityId.generate();
      await seedAccount({ id: identityId });
      const prisma = await getPrisma();

      // Seed the Goal + KeyResult rows required by the goal-binding FK.
      const goalId = `IGoalId_${randomUUID()}`;
      const keyResultId = `IKeyResultId_${randomUUID()}`;
      await prisma.goal.create({
        data: {
          id: goalId,
          identityId,
          name: 'Outbox Rollback Goal',
          status: 'InProgress',
        },
      });
      await prisma.keyResult.create({
        data: {
          id: keyResultId,
          identityId,
          goalId,
          title: 'KR',
          aggregationMethod: 'Sum',
          initialValue: 0,
          trackingBaseValue: 0,
          currentValue: 0,
          targetValue: 10,
          weight: 1,
        },
      });
      const module = createTaskPrismaModule(prisma, {
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        goalReadPort: {
          getKeyResultMeasurementContext: vi
            .fn()
            .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
        },
      });
      const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);

      const createSchedule = canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      );
      const createRes = await module.api.createTaskPlan({
        identityId,
        name: 'Goal Task',
        schedule: createSchedule.toDTO(),
        importance: ImportanceLevel.Moderate,
        goalBinding: {
          goalId,
          keyResultId,
          progressRule:
            mode === 'Prompt'
              ? { mode: 'Prompt', trigger: 'EachCompletion', suggestedValue: 99 }
              : { mode: 'Fixed', value: 1, trigger: TaskGoalBindingTrigger.EachCompletion },
        },
      });
      expect(createRes.ok).toBe(true);
      if (!createRes.ok) return;

      const occurrences = await module.taskOccurrenceRepository.findByPlanId(
        createRes.data.plan.id,
        identityId,
      );
      expect(occurrences.length).toBeGreaterThan(0);
      const occurrenceId = String(occurrences[0].id);

      dispatchSpy.mockClear();

      const result = await module.api.completeTaskOccurrence(
        occurrenceId,
        identityId,
        value === undefined
          ? { note: 'Task only' }
          : { note: 'Task note', goalMeasurement: { value, note: 'Measured' } },
      );
      expect(result).toBeOk();
      expect(
        (await prisma.taskOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } })).status,
      ).toBe('Completed');
      const outbox = await prisma.taskGoalOutbox.findMany({
        where: { taskOccurrenceId: occurrenceId },
      });
      expect(outbox).toHaveLength(value === undefined ? 0 : 1);
      if (value !== undefined)
        expect(JSON.parse(outbox[0].payload)).toMatchObject({
          recordingMode: 'PromptedUserMeasurement',
          value,
          note: 'Measured',
          source: { type: 'TaskOccurrence', id: occurrenceId },
        });
      module.dispose();
    },
  );

  it('refills a new occurrence for an existing plan, publishes the generation event, and keeps the plan version stable (#1360 finding 06)', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const prisma = await getPrisma();
    const module = createTaskPrismaModule(prisma, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    });
    const now = Date.now();
    const fromDate = now - 2 * DAY_MS;
    const plan = TaskPlan.create({
      identityId,
      title: 'Refill existing plan',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        fromDate,
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      ),
      importance: ImportanceLevel.Moderate,
    });
    await module.taskPlanRepository.save(plan);
    const initial = await prisma.taskPlan.findUniqueOrThrow({ where: { id: String(plan.id) } });
    expect(initial.version).toBe(1);

    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);

    const result = await module.api.generateTaskOccurrences(String(plan.id), String(identityId), {
      fromDate,
      toDate: now + DAY_MS,
    });

    expect(result).toBeOk();
    const persisted = await module.taskOccurrenceRepository.findByPlanId(
      String(plan.id),
      String(identityId),
    );
    expect(persisted.length).toBeGreaterThan(0);
    // 计划本身无变更：补齐不得无谓推进版本，也不得重写计划行。
    const after = await prisma.taskPlan.findUniqueOrThrow({ where: { id: String(plan.id) } });
    expect(after.version).toBe(1);
    expect(dispatchSpy).toHaveBeenCalledWith(
      'task:occurrence-generated',
      expect.objectContaining({ planId: String(plan.id) }),
      expect.anything(),
    );

    module.dispose();
  });

  it('binds and unbinds an existing plan with exactly one version advance per command (#1360 finding 11)', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const prisma = await getPrisma();
    const goalId = `IGoalId_${randomUUID()}`;
    await prisma.goal.create({
      data: { id: goalId, identityId, name: 'Bind Goal', status: 'InProgress' },
    });
    const module = createTaskPrismaModule(prisma, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    });
    const plan = TaskPlan.create({
      identityId,
      title: 'Bindable plan',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.OneTime,
        Date.now() + DAY_MS,
        anAllDayTiming(),
        null,
        TASK_TEST_TIME_CONTEXT,
      ),
      importance: ImportanceLevel.Moderate,
    });
    await module.taskPlanRepository.save(plan);

    const bind = await module.api.bindTaskToGoal(String(plan.id), String(identityId), {
      goalId,
      keyResultId: null,
    });
    expect(bind).toBeOk();
    let row = await prisma.taskPlan.findUniqueOrThrow({ where: { id: String(plan.id) } });
    expect(row.version).toBe(2);
    expect(row.goalId).toBe(goalId);

    const unbind = await module.api.unbindTaskFromGoal(String(plan.id), String(identityId));
    expect(unbind).toBeOk();
    row = await prisma.taskPlan.findUniqueOrThrow({ where: { id: String(plan.id) } });
    expect(row.version).toBe(3);
    expect(row.goalId).toBeNull();

    module.dispose();
  });

  it('continues refilling later plans when one plan fails in the maintenance loop (#1360 finding 06)', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });
    const prisma = await getPrisma();
    const module = createTaskPrismaModule(prisma, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    });
    const now = Date.now();
    const createPlan = (title: string) =>
      TaskPlan.create({
        identityId,
        title,
        schedule: canonicalTaskPlanScheduleForTest(
          TaskPlanScheduleKind.Recurring,
          now - 2 * DAY_MS,
          anAllDayTiming(),
          aDailyRecurrence(),
          TASK_TEST_TIME_CONTEXT,
        ),
        importance: ImportanceLevel.Moderate,
      });
    await module.taskPlanRepository.save(createPlan('Isolation plan A'));
    await module.taskPlanRepository.save(createPlan('Isolation plan B'));

    const ordered = await module.taskPlanRepository.findActiveRecurringPlansForMaterialization();
    expect(ordered.length).toBeGreaterThanOrEqual(2);
    const failingPlanId = String(ordered[0]!.id);
    const survivingPlanIds = ordered.slice(1).map((plan) => String(plan.id));

    const realGeneration = new TaskOccurrenceGenerationService();
    const generationService = {
      generateOccurrences: (
        plan: TaskPlan,
        timeContext: Parameters<TaskOccurrenceGenerationService['generateOccurrences']>[1],
        options: Parameters<TaskOccurrenceGenerationService['generateOccurrences']>[2],
      ) => {
        if (String(plan.id) === failingPlanId) {
          throw new Error('synthetic single-plan failure');
        }
        return realGeneration.generateOccurrences(plan, timeContext, {
          ...options,
          targetDate: (options.now ?? now) + 2 * DAY_MS,
        });
      },
    };

    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    const runtime = createTaskOccurrenceMaintenanceRuntime({
      taskPlanRepository: module.taskPlanRepository,
      taskOccurrenceRepository: module.taskOccurrenceRepository,
      taskWriteTransactionRunner: new PrismaTaskWriteTransactionRunner(prisma),
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      now: () => now,
      generationService: generationService as never,
    });

    await runtime.start();
    await runtime.stop();

    const failedOccurrences = await module.taskOccurrenceRepository.findByPlanId(
      failingPlanId,
      String(identityId),
    );
    expect(failedOccurrences).toHaveLength(0);
    for (const planId of survivingPlanIds) {
      const occurrences = await module.taskOccurrenceRepository.findByPlanId(
        planId,
        String(identityId),
      );
      expect(occurrences.length).toBeGreaterThan(0);
      expect(dispatchSpy).toHaveBeenCalledWith(
        'task:occurrence-generated',
        expect.objectContaining({ planId }),
        expect.anything(),
      );
    }

    module.dispose();
  });
});
