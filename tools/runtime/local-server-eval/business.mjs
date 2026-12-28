import assert from 'node:assert/strict';
import { join } from 'node:path';
import { PowerSyncDatabase } from '@powersync/node';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { createTaskModule, createTaskPowerSyncRepositories } from '@memoflow/task/mobile';
import { CreateTaskPlanSchema } from '@memoflow/task-contracts';
import { createTimeContext } from '@memoflow/time';
import { createOfflineTaskClient } from '../../../apps/web/src/platform/mobile/offline/offline-task-client';
import { ScheduledInvocationQueue } from '../../../packages/scheduler/src/server/application/scheduler/scheduled-invocation-queue';
import { PowerSyncScheduledInvocationRepository } from '../../../packages/scheduler/src/server/infrastructure/adapters/powersync/scheduled-invocation-powersync.repository';

function value(result) {
  if (!result.ok) throw new Error(result.error.code);
  return result.data;
}

export async function openBusiness(root, identityId) {
  const db = new PowerSyncDatabase({
    schema: PowerSyncAppSchema,
    database: { dbFilename: join(root, 'business.sqlite') },
  });
  const userTimeContextPort = {
    async getUserTimeContext() {
      return createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
    },
  };
  const repositories = createTaskPowerSyncRepositories(db);
  const instance = createTaskModule({ ...repositories, userTimeContextPort });
  const task = createOfflineTaskClient({
    instance,
    userTimeContextPort,
    getIdentityId: () => identityId,
    planRepository: repositories.taskPlanRepository,
    occurrenceRepository: repositories.taskOccurrenceRepository,
  });
  const repository = new PowerSyncScheduledInvocationRepository(db);
  const queue = new ScheduledInvocationQueue({
    repository,
    executionDomain: 'local',
    hasPeerExecutor: () => false,
    shouldExecuteIdentity: (id) => id === identityId,
    handlerRegistry: {
      async execute(context) {
        assert.equal(context.handlerKey, 'eval.count');
        assert.equal(context.identityId, identityId);
        // Deliberately append every call, even a duplicate. No OS notification.
        await db.execute('INSERT INTO eval_calls(plan) VALUES (?)', [context.owner.id]);
        return { status: 'succeeded' };
      },
    },
  });
  async function close() {
    queue.stop();
    await queue.drain();
    await instance.dispose();
    await db.close();
  }
  try {
    await db.waitForReady();
    await db.execute('CREATE TABLE IF NOT EXISTS eval_calls (plan TEXT NOT NULL)');
    await instance.start();
    await queue.start();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    async create() {
      // This fixture has exactly one immutable command, serialized by the server.
      const { plans } = value(await task.listPlans());
      if (plans.length) return plans[0].id;
      const { plan } = value(
        await task.createPlan(
          CreateTaskPlanSchema.parse({
            name: 'Local probe',
            importance: 'Moderate',
            schedule: {
              kind: 'OneTime',
              date: new Date().toISOString().slice(0, 10),
              timing: { kind: 'AllDay' },
            },
          }),
        ),
      );
      const now = Date.now();
      const invocation = {
        id: crypto.randomUUID(),
        identityId,
        ownerType: 'task',
        ownerId: plan.id,
        schedulingKey: 'eval:' + plan.id,
        handlerKey: 'eval.count',
        runAt: now + 250,
        payloadVersion: 1,
        payload: null,
        sourceRevision: null,
        priority: 'normal',
        retryPolicy: {
          enabled: false,
          maxRetries: 0,
          initialDelayMs: 100,
          maxDelayMs: 1000,
          backoffMultiplier: 2,
        },
        timeoutMs: null,
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: null,
        claimToken: null,
        claimExpiresAt: null,
        fencingToken: 0,
        observability: { name: 'Probe', tags: [] },
        createdAt: now,
        updatedAt: now,
      };
      await repository.save(invocation);
      queue.add(invocation);
      return plan.id;
    },
    async read() {
      const { plans, total } = value(await task.listPlans());
      const plan = plans.length ? value(await task.getPlan(plans[0].id)) : null;
      return {
        total,
        id: plan?.id,
        name: plan?.name,
        jobs: await db.getAll('SELECT status FROM scheduled_invocations'),
        attempts: await db.getAll('SELECT outcome FROM invocation_attempts'),
        calls: await db.getAll('SELECT plan FROM eval_calls'),
      };
    },
  };
}
