import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { IdentityId } from '@memoflow/utils/domain';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import {
  TaskGoalBindingTrigger,
  TaskPlanCompletionPolicy,
  TaskPlanOutcome,
  TaskPlanScheduleKind,
  TaskRecurrenceEndKind,
} from '@memoflow/task-contracts';
import { TaskPlan } from '../domain/aggregates/task-plan';
import { TaskOccurrence } from '../domain/aggregates/task-occurrence';
import {
  canonicalTaskOccurrenceScheduleForTest,
  canonicalTaskPlanScheduleForTest,
  aDailyRecurrence,
  anAllDayTiming,
  TASK_TEST_TIME_CONTEXT,
  TASK_TEST_USER_TIME_CONTEXT_PORT,
} from '../../testing';
import {} from '../domain/value-objects';
import { createTaskPrismaModule } from './prisma';
import {
  cleanTaskTables,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '../../__tests__/integration-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

type SeededPlan = Awaited<ReturnType<typeof seedFifteenOccurrencePlan>>;

async function seedFifteenOccurrencePlan(
  completionPolicy: (typeof TaskPlanCompletionPolicy)[keyof typeof TaskPlanCompletionPolicy],
): Promise<{
  identityId: IdentityId;
  module: ReturnType<typeof createTaskPrismaModule>;
  plan: TaskPlan;
  finalInstance: TaskOccurrence;
}> {
  const identityId = IdentityId.generate();
  await seedAccount({ id: identityId });
  const prisma = await getPrisma();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const goalId = `goal-${suffix}`;
  const keyResultId = `kr-${suffix}`;

  await prisma.goal.create({
    data: { id: goalId, identityId, name: 'Graduation requirement', status: 'InProgress' },
  });
  await prisma.keyResult.create({
    data: {
      id: keyResultId,
      identityId,
      goalId,
      title: 'Second-class credits',
      aggregationMethod: 'Sum',
      initialValue: 40,
      trackingBaseValue: 40,
      currentValue: 40,
      targetValue: 50,
      weight: 1,
    },
  });

  const module = createTaskPrismaModule(prisma, {
    userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
  });
  const start = Date.now() - 14 * DAY_MS;
  const plan = TaskPlan.create({
    identityId,
    title: 'Plant check-in 15-day plan',
    schedule: canonicalTaskPlanScheduleForTest(
      TaskPlanScheduleKind.Recurring,
      start,
      anAllDayTiming(),
      { ...aDailyRecurrence(), end: { kind: TaskRecurrenceEndKind.Count, count: 15 } },
      TASK_TEST_TIME_CONTEXT,
    ),
    importance: ImportanceLevel.Moderate,
    completionPolicy,
    goalBinding: {
      goalId,
      keyResultId,
      contribution: { value: 1, trigger: TaskGoalBindingTrigger.PlanCompletion },
    },
  });
  plan.clearDomainEvents();
  await module.taskPlanRepository.save(plan);

  const occurrences: TaskOccurrence[] = [];
  for (let index = 0; index < 15; index += 1) {
    const occurrenceDate = start + index * DAY_MS;
    const occurrence = TaskOccurrence.create({
      planId: plan.id,
      identityId,
      scheduleSnapshot: canonicalTaskOccurrenceScheduleForTest(
        occurrenceDate,
        anAllDayTiming(),
        TASK_TEST_TIME_CONTEXT,
      ),
      importanceSnapshot: ImportanceLevel.Moderate,
    });
    if (index < 14) occurrence.complete();
    occurrence.clearDomainEvents();
    occurrences.push(occurrence);
  }
  await module.taskOccurrenceRepository.saveMany(occurrences);

  return { identityId, module, plan, finalInstance: occurrences[14] };
}

async function loadOutcome(seed: SeededPlan, expectedVersion = seed.plan.version) {
  const saved = await seed.module.taskPlanRepository.findByIdForIdentity(
    String(seed.identityId),
    String(seed.plan.id),
  );
  expect(saved?.version).toBe(expectedVersion);
  return saved?.outcome;
}

describe('SETTLE-3501 finite-plan durable settlement', () => {
  afterAll(async () => {
    await disconnectPrisma();
  });

  beforeEach(async () => {
    await cleanTaskTables();
  });

  it('Fixture A: waived final occurrence closes the 15-day plan as Succeeded and enqueues one TaskPlan settlement', async () => {
    const seed = await seedFifteenOccurrencePlan(TaskPlanCompletionPolicy.AllowCorrection);
    const prisma = await getPrisma();

    expect(await prisma.taskGoalOutbox.count({ where: { taskPlanId: String(seed.plan.id) } })).toBe(
      0,
    );

    const result = await seed.module.api.skipTaskOccurrence(
      String(seed.finalInstance.id),
      String(seed.identityId),
      { reason: 'official waiver' },
    );

    expect(result.ok).toBe(true);
    expect(await loadOutcome(seed)).toBe(TaskPlanOutcome.Succeeded);
    const rows = await prisma.taskGoalOutbox.findMany({
      where: { taskPlanId: String(seed.plan.id) },
    });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toMatchObject({
      schemaVersion: 2,
      action: 'apply',
      source: { type: 'TaskPlan', id: String(seed.plan.id) },
      value: 1,
    });

    seed.module.dispose();
  });

  it('Fixture A: 15/15 settles once, uncomplete reverts, and correction can settle the plan again', async () => {
    const seed = await seedFifteenOccurrencePlan(TaskPlanCompletionPolicy.AllowCorrection);
    const prisma = await getPrisma();
    const where = { taskPlanId: String(seed.plan.id) };

    expect(await prisma.taskGoalOutbox.count({ where })).toBe(0);
    expect(
      (
        await seed.module.api.completeTaskOccurrence(
          String(seed.finalInstance.id),
          String(seed.identityId),
        )
      ).ok,
    ).toBe(true);
    expect(await loadOutcome(seed)).toBe(TaskPlanOutcome.Succeeded);

    const firstApply = (await prisma.taskGoalOutbox.findMany({ where }))
      .map((row) => ({ row, payload: JSON.parse(row.payload) as Record<string, unknown> }))
      .find(({ payload }) => payload.action === 'apply');
    expect(firstApply?.payload).toMatchObject({
      source: { type: 'TaskPlan', id: String(seed.plan.id) },
    });

    expect(
      (
        await seed.module.api.uncompleteTaskOccurrence(
          String(seed.finalInstance.id),
          String(seed.identityId),
        )
      ).ok,
    ).toBe(true);
    expect(await loadOutcome(seed)).toBe(TaskPlanOutcome.Open);
    const afterRevert = (await prisma.taskGoalOutbox.findMany({ where })).map((row) => ({
      row,
      payload: JSON.parse(row.payload) as { action?: string; sources?: Array<{ type?: string }> },
    }));
    expect(
      afterRevert.some(
        ({ payload }) =>
          payload.action === 'revert' &&
          payload.sources?.some((source) => source.type === 'TaskPlan'),
      ),
    ).toBe(true);

    expect(
      (
        await seed.module.api.completeTaskOccurrence(
          String(seed.finalInstance.id),
          String(seed.identityId),
        )
      ).ok,
    ).toBe(true);
    expect(await loadOutcome(seed)).toBe(TaskPlanOutcome.Succeeded);
    const planApplyIds = (await prisma.taskGoalOutbox.findMany({ where }))
      .filter((row) => {
        const payload = JSON.parse(row.payload) as { action?: string; source?: { type?: string } };
        return payload.action === 'apply' && payload.source?.type === 'TaskPlan';
      })
      .map((row) => row.eventId);
    expect(planApplyIds).toHaveLength(2);
    expect(new Set(planApplyIds).size).toBe(2);

    seed.module.dispose();
  });

  it.each(Object.values(TaskPlanCompletionPolicy))(
    'Fixture A: resolved final Missed closes as Failed without settlement regardless of compatibility policy: %s',
    async (completionPolicy) => {
      const seed = await seedFifteenOccurrencePlan(completionPolicy);
      const prisma = await getPrisma();

      const result = await seed.module.api.markTaskOccurrenceMissed(
        String(seed.finalInstance.id),
        String(seed.identityId),
        { reason: 'confirmed missed' },
      );

      expect(result.ok).toBe(true);
      expect(await loadOutcome(seed)).toBe(TaskPlanOutcome.Failed);
      expect(
        await prisma.taskGoalOutbox.count({
          where: { taskPlanId: String(seed.plan.id) },
        }),
      ).toBe(0);

      seed.module.dispose();
    },
  );

  it('abandon removes current/future incomplete occurrences, preserves history, and excludes the plan from materialization', async () => {
    const seed = await seedFifteenOccurrencePlan(TaskPlanCompletionPolicy.AllowCorrection);
    try {
      const extraOccurrences = [-1, 1, 2, 3, 4, 5].map((offset) =>
        TaskOccurrence.create({
          planId: seed.plan.id,
          identityId: seed.identityId,
          scheduleSnapshot: canonicalTaskOccurrenceScheduleForTest(
            Date.now() + offset * DAY_MS,
            anAllDayTiming(),
            TASK_TEST_TIME_CONTEXT,
          ),
          importanceSnapshot: ImportanceLevel.Moderate,
        }),
      );
      extraOccurrences[2].start();
      extraOccurrences[3].complete();
      extraOccurrences[4].skip();
      extraOccurrences[5].markMissed();
      await seed.module.taskOccurrenceRepository.saveMany(extraOccurrences);
      const before = await seed.module.taskOccurrenceRepository.findByPlanId(
        String(seed.plan.id),
        String(seed.identityId),
      );
      expect(
        (await seed.module.taskPlanRepository.findActiveRecurringPlansForMaterialization()).map(
          (plan) => plan.id,
        ),
      ).toContain(seed.plan.id);

      const result = await seed.module.api.abandonTaskPlan(
        String(seed.plan.id),
        String(seed.identityId),
        { reason: 'End plan' },
      );
      expect(result.ok).toBe(true);
      // Abandon is an explicit user command, not an evaluator projection.
      expect(await loadOutcome(seed, seed.plan.version + 1)).toBe(TaskPlanOutcome.Abandoned);
      const after = await seed.module.taskOccurrenceRepository.findByPlanId(
        String(seed.plan.id),
        String(seed.identityId),
      );
      const removed = new Set([
        seed.finalInstance.id,
        extraOccurrences[1].id,
        extraOccurrences[2].id,
      ]);
      expect(after.map((occurrence) => occurrence.id).sort()).toEqual(
        before
          .filter((occurrence) => !removed.has(occurrence.id))
          .map((occurrence) => occurrence.id)
          .sort(),
      );
      expect(
        (await seed.module.taskPlanRepository.findActiveRecurringPlansForMaterialization()).map(
          (plan) => plan.id,
        ),
      ).not.toContain(seed.plan.id);
    } finally {
      seed.module.dispose();
    }
  });
});
