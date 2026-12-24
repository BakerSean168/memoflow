import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TaskGoalBindingTrigger } from '@memoflow/task-contracts';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import { prisma } from '@memoflow/database';
import { IdentityId } from '@memoflow/utils/domain';
import {
  retractTaskContributionPrisma,
  createGoalPrismaModule,
  createGoalTaskProgressPrismaHandler,
} from '@memoflow/goal';
import { PrismaGoalRelationCleanupCapability } from '@memoflow/relation';
import {
  PrismaTaskBindingReadPort,
  createTaskModule,
  createTaskPrismaGoalOutboxRuntime,
  createTaskPrismaModule,
  createTaskPrismaRepositories,
  createTaskRuntimeContribution,
} from '@memoflow/task';
import { TASK_TEST_TIME_CONTEXT, TASK_TEST_USER_TIME_CONTEXT_PORT } from '@memoflow/task/testing';
import { createTaskApiModule, type TaskApiModuleDef } from '@memoflow/task/api';
import {
  cleanAll,
  disconnectPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';
import { createTimeFacade } from '@memoflow/time';

const execFileAsync = promisify(execFile);

function composeGoalHost() {
  return createGoalPrismaModule(prisma, {
    taskBindingReadPort: new PrismaTaskBindingReadPort(prisma, TASK_TEST_USER_TIME_CONTEXT_PORT),
    userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    relationCleanupFactory: (tx) => new PrismaGoalRelationCleanupCapability(tx),
  });
}

function composeRestartedTaskHost(): TaskApiModuleDef {
  const taskRepositories = createTaskPrismaRepositories(prisma);
  const runtimeContributions = [
    createTaskRuntimeContribution(),
    createTaskPrismaGoalOutboxRuntime(prisma, createGoalTaskProgressPrismaHandler(prisma)),
  ];
  const instance = createTaskModule({
    ...taskRepositories,
    userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
    goalReadPort: composeGoalHost().api,
    runtimeContributions,
  });

  return createTaskApiModule({ instance });
}

describe('API host Task -> Goal restart recovery', () => {
  beforeEach(async () => {
    await cleanAll();
  });

  afterAll(async () => {
    await cleanAll();
    await disconnectPrisma();
  });

  it('Fixture B API: EachCompletion survives host restart, stays idempotent, and updates Goal once', async () => {
    const identityId = IdentityId.generate();
    await seedAccount({ id: identityId });

    const goalModule = composeGoalHost();
    const createdGoal = await goalModule.api.createGoal(
      {
        name: 'Recover Task contribution after restart',
        color: '#2563eb',
        importance: ImportanceLevel.Important,
        tags: [],
        initialKeyResults: [
          {
            title: 'Complete the durable task',
            valueType: 'Incremental',
            calculationMethod: 'Sum',
            startValue: 0,
            currentValue: 0,
            targetValue: 10,
            weight: 1,
          },
        ],
      },
      { identityId },
    );
    expect(createdGoal.ok).toBe(true);
    if (!createdGoal.ok) return;

    const goalId = createdGoal.data.readModel.id;
    const keyResultId = createdGoal.data.readModel.keyResults[0]?.id;
    expect(keyResultId).toBeDefined();
    if (!keyResultId) return;

    const taskModule = createTaskPrismaModule(prisma, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      goalReadPort: goalModule.api,
      retractTaskContribution: retractTaskContributionPrisma,
    });
    const taskDate = createTimeFacade({ context: TASK_TEST_TIME_CONTEXT }).calendar.toYmd(
      Date.now(),
    );
    const createdTask = await taskModule.api.createTaskPlan({
      identityId,
      name: 'Persist contribution before host exit',
      schedule: { kind: 'OneTime', date: taskDate, timing: { kind: 'AllDay' } },
      importance: ImportanceLevel.Moderate,
      labelIds: [],
      goalBinding: {
        goalId,
        keyResultId,
        contribution: { value: 2, trigger: TaskGoalBindingTrigger.EachCompletion },
      },
    });
    expect(createdTask.ok, JSON.stringify(createdTask)).toBe(true);
    if (!createdTask.ok) return;

    const taskOccurrence = await prisma.taskOccurrence.findFirstOrThrow({
      where: { planId: createdTask.data.plan.id },
    });
    const fixturePath = path.resolve(__dirname, 'fixtures/complete-task-and-exit.ts');
    const tsxPath = path.resolve(__dirname, '../../../../../node_modules/tsx/dist/cli.mjs');
    const workspaceTsconfigPath = path.resolve(
      __dirname,
      '../../../../../tsconfig.workspace-paths.json',
    );

    const child = await execFileAsync(
      process.execPath,
      [
        tsxPath,
        '--tsconfig',
        workspaceTsconfigPath,
        fixturePath,
        taskOccurrence.id,
        String(identityId),
      ],
      { env: process.env },
    );
    expect(child.stdout).toContain('TASK_COMMITTED');

    await expect(
      prisma.taskGoalOutbox.findFirstOrThrow({
        where: { taskOccurrenceId: taskOccurrence.id },
      }),
    ).resolves.toMatchObject({ status: 'PENDING' });
    await expect(prisma.goalRecord.count({ where: { keyResultId } })).resolves.toBe(0);

    const restartedHost = composeRestartedTaskHost();
    const app = express();
    await restartedHost.register({
      app,
      router: express.Router(),
      middleware: {
        auth: (_request, _response, next) => next(),
        requireRole: () => (_request, _response, next) => next(),
      },
    });

    await expect
      .poll(
        async () =>
          (
            await prisma.taskGoalOutbox.findFirstOrThrow({
              where: { taskOccurrenceId: taskOccurrence.id },
              select: { status: true },
            })
          ).status,
        { timeout: 10_000 },
      )
      .toBe('DELIVERED');

    await expect(prisma.goalRecord.count({ where: { keyResultId } })).resolves.toBe(1);
    await expect(
      prisma.keyResult.findUniqueOrThrow({ where: { id: keyResultId } }),
    ).resolves.toMatchObject({ currentValue: 2 });

    await restartedHost.destroy?.();

    const secondRestart = composeRestartedTaskHost();
    await secondRestart.register({
      app,
      router: express.Router(),
      middleware: {
        auth: (_request, _response, next) => next(),
        requireRole: () => (_request, _response, next) => next(),
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(prisma.goalRecord.count({ where: { keyResultId } })).resolves.toBe(1);
    await secondRestart.destroy?.();

    // No dispatcher: the contribution is already retracted on command return.
    const result = await taskModule.api.deleteTaskOccurrence(taskOccurrence.id, identityId);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    await expect(
      prisma.taskOccurrence.findUniqueOrThrow({ where: { id: taskOccurrence.id } }),
    ).resolves.toMatchObject({ deletedAt: expect.any(Date), status: 'Completed' });
    await expect(
      prisma.goalRecord.findFirstOrThrow({ where: { keyResultId } }),
    ).resolves.toMatchObject({ retractedAt: expect.any(Date) });
    await expect(
      prisma.keyResult.findUniqueOrThrow({ where: { id: keyResultId } }),
    ).resolves.toMatchObject({ currentValue: 0 });
    await expect(
      prisma.taskPlan.findUniqueOrThrow({ where: { id: createdTask.data.plan.id } }),
    ).resolves.toMatchObject({ outcome: 'Open' });
    expect((await taskModule.api.deleteTaskOccurrence(taskOccurrence.id, identityId)).ok).toBe(
      true,
    );
  });
});
