import { LabelService, PrismaLabelRepository } from '@memoflow/label';
import { createSchedulerPrismaRepositories, deriveInvocationAttemptId } from '@memoflow/scheduler';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { getTestDatabaseUrl } from '@memoflow/test-utils/setup/database';
import { lockProfileImportAccountRevision } from '../../modules/powersync/profile-import-account-revision';
import {
  createIsolatedGoalReminderCutover,
  createGoalReminderCloudFence,
} from '../../runtime/goal-reminder-cutover';
import { createGoalReminderConsumptionUpload } from '../../runtime/goal-reminder-consumption-upload';
import {
  buildGoalReminderNotificationRequest,
  createGoalPrismaReminderFireHandler,
} from '@memoflow/goal/schedule-execution';
import {
  createNotificationDurableRuntime,
  createNotificationPrismaRepositories,
} from '@memoflow/notification';
import { absoluteTaskReminderIdentity } from '@memoflow/task/schedule-projection';
import { buildTaskReminderNotificationRequest } from '@memoflow/task/schedule-execution';
import { derivePrefixedId } from '@memoflow/utils/shared';
import {
  createIsolatedTaskReminderCutover,
  createTaskReminderCloudFence,
} from '../../runtime/task-reminder-cutover';
import { createTaskReminderConsumptionUpload } from '../../runtime/task-reminder-consumption-upload';
import {
  createExternalAgentScopePolicy,
  type GatewayToolCheckpoint,
} from '@memoflow/agent-gateway';
import { createReadGateway } from '@memoflow/agent-gateway/server';
import { createAccountPrismaActiveQuery } from '@memoflow/account';
import { createScopedPatService } from '@memoflow/cloud-auth/server';
import { prisma } from '@memoflow/database';
import { createTimeContext } from '@memoflow/time';
import { IdentityId } from '@memoflow/utils/domain';
import type { Express } from 'express';
import express, { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, expect, it } from 'vitest';
import {
  cleanAll,
  disconnectPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';
import type { DatabaseClient } from '../../shared/contracts/api-module';
import { composePowerSyncApiModule } from '../../modules/powersync/module';
import { bindGatewayWrites } from '../../modules/agent-gateway/write.port';

/**
 * Cross-boundary proof for ADR-125: a cloud MCP write and a desktop PowerSync
 * uplink racing on the same `goals` / `task_plans` row. Both legs use the real
 * server entry points and the real PostgreSQL database.
 */
const audience = 'http://127.0.0.1/mcp';
const time = {
  getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
};
const cx = (identityId: string) => ({
  identityId,
  source: 'http' as const,
  requestId: 'uat',
  traceId: 'uat',
  startedAt: Date.now(),
});

function mcpRequest(secret: string, method: string, name: string, args: unknown): Request {
  return new Request(audience, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': method,
      'Mcp-Name': name,
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'sync-guard', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
}

async function createFixture() {
  const identityId = String(IdentityId.generate());
  await seedAccount({ id: identityId });
  const pats = createScopedPatService({
    scopePolicy: createExternalAgentScopePolicy({ writeEnabled: true }),
    database: prisma,
    audience,
    accountIsActive: createAccountPrismaActiveQuery(prisma),
  });
  const pat = await pats.create(identityId, {
    name: 'sync guard',
    scopes: ['goals:write', 'tasks:write', 'goals:read'],
  });
  const gateway = createReadGateway({
    enabled: true,
    toolCheckpoint: (async (_principal, _tool, work) => work()) satisfies GatewayToolCheckpoint,
    audience,
    trustedOrigins: [],
    cursorSecret: 'test-only-secret-'.repeat(3),
    credentials: { authenticate: pats.authenticate, consumeReadQuota: pats.consumeReadQuota },
    consumeOwnerQuota: async () => true,
    audit: () => {},
    goals: {
      getGoal: async () => null,
      searchGoalPage: async () => ({ items: [], hasMore: false, next: null }),
    },
    writes: bindGatewayWrites(prisma, time),
  });
  const call = async (name: string, args: unknown) => {
    const response = await gateway.fetch(
      mcpRequest(pat.secret, 'tools/call', name, args),
      cx(identityId),
    );
    const payload: unknown = await response.json();
    return payload as {
      result?: { structuredContent?: unknown; isError?: boolean; content?: { text: string }[] };
    };
  };
  return { identityId, call };
}

function createUplinkApp(
  identityId: string,
  onTaskReminderConsumption?: Parameters<
    typeof composePowerSyncApiModule
  >[0]['onTaskReminderConsumption'],
  onGoalReminderConsumption?: Parameters<
    typeof composePowerSyncApiModule
  >[0]['onGoalReminderConsumption'],
  allowConditionalProfileImport?: boolean,
): Express {
  const app = express();
  app.use(express.json());
  const router = Router();
  app.use('/api/v1', router);
  composePowerSyncApiModule({
    db: prisma as unknown as DatabaseClient,
    onTaskReminderConsumption,
    onGoalReminderConsumption,
    allowConditionalProfileImport: () => allowConditionalProfileImport === true,
  }).register({
    app,
    router,
    middleware: {
      auth: (req, _res, next) => {
        (req as typeof req & { user?: { identityId: string } }).user = { identityId };
        next();
      },
      requireRole: () => (_req, _res, next) => next(),
    },
  });
  return app;
}

function upload(app: Express, ops: unknown[], transactionId = randomBytes(32).toString('hex')) {
  return request(app)
    .put('/api/v1/powersync/crud')
    .send({ transactions: [{ transactionId, ops }] });
}

beforeEach(cleanAll);
afterAll(disconnectPrisma);

it('checks schedule deletion and both Routine business keys atomically on reconnect', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const schedule = { type: 'schedules', id: 'calendar' };
  const membership = { type: 'routine_profile_memberships', id: identityId + ':work:r' };
  const override = { type: 'routine_temporary_overrides', id: identityId + ':r' };
  const keys = { routine_id: 'r', profile_id: 'work' };
  await upload(app, [
    {
      ...schedule,
      op: 'PUT',
      data: { title: 'Base', range_kind: 'AllDay', all_day_start: '2026-12-07', version: 1 },
    },
    { type: 'routine_definitions', id: 'r', op: 'PUT', data: { name: 'Walk', version: 1 } },
    { type: 'routine_profiles', id: 'work', op: 'PUT', data: { name: 'Work', version: 1 } },
    { ...membership, op: 'PUT', data: { ...keys, enabled: 1, version: 1 } },
    { ...override, op: 'PUT', data: { routine_id: 'r', override_json: '{}', version: 1 } },
  ]).expect(200);
  await upload(app, [
    { ...schedule, op: 'PATCH', data: { title: 'Updated', version: 2 } },
    { ...membership, op: 'PATCH', old: { ...keys, version: 1 }, data: { enabled: 0, version: 2 } },
    {
      ...override,
      op: 'PATCH',
      old: { routine_id: 'r', version: 1 },
      data: { override_json: '{"a":2}', version: 2 },
    },
  ]).expect(200);
  const remove = { ...schedule, op: 'DELETE', old: { identity_id: identityId, version: 2 } };
  for (const stale of [
    { ...remove, old: { identity_id: identityId, version: 1 } },
    { ...membership, op: 'PATCH', old: { ...keys, version: 1 }, data: { enabled: 1, version: 2 } },
    { ...override, op: 'DELETE', old: { routine_id: 'r', version: 1 } },
  ]) {
    const result = await upload(app, stale.type === 'schedules' ? [stale] : [remove, stale]).expect(
      409,
    );
    expect(result.body.error.context).toMatchObject({
      code: 'row_version_conflict',
      table: stale.type,
      rowId: stale.id,
      operation: stale.op,
      currentVersion: 2,
    });
    expect(await prisma.schedule.findUnique({ where: { id: schedule.id } })).toMatchObject({
      title: 'Updated',
      version: 2,
    });
  }
  await upload(app, [
    remove,
    { ...membership, op: 'DELETE', old: { ...keys, version: 2 } },
    { ...override, op: 'DELETE', old: { routine_id: 'r', version: 2 } },
  ]).expect(200);
  expect(await prisma.schedule.findUnique({ where: { id: schedule.id } })).toBeNull();
  expect(await prisma.routineProfileMembership.count({ where: { identityId } })).toBe(0);
  expect(await prisma.routineTemporaryOverride.count({ where: { identityId } })).toBe(0);
});

it('replays a committed calendar create after response loss without reviving a later deletion', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const transactionId = randomBytes(32).toString('hex');
  const id = 'deleted-calendar';
  const ops = [
    {
      op: 'PUT',
      type: 'schedules',
      id,
      data: { title: 'Monday', range_kind: 'AllDay', all_day_start: '2026-12-07', version: 1 },
    },
  ];
  const first = await upload(app, ops, transactionId).expect(200);
  expect(first.body.data.transactionIds).toEqual([transactionId]);
  await prisma.schedule.delete({ where: { id, identityId } });
  const retry = await upload(createUplinkApp(identityId), ops, transactionId).expect(200);
  expect(retry.body.data).toEqual(first.body.data);
  expect(await prisma.schedule.findUnique({ where: { id } })).toBeNull();
});

it('acknowledges the original preference revision before processing new edits after reconnect', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const id = 'presentation-reconnect';
  const payload = (theme: string) => ({ theme, language: 'zh-CN', accent: 'brand-gold' });
  const patch = (theme: string) => [
    {
      op: 'PATCH',
      type: 'user_preference_records',
      id,
      data: { payload: JSON.stringify(payload(theme)), revision: 2 },
    },
  ];
  await prisma.userPreferenceRecord.create({
    data: { id, identityId, namespace: 'presentation', payload: payload('auto'), revision: 1 },
  });
  const original = { transactionId: randomBytes(32).toString('hex'), ops: patch('dark') };
  const first = await upload(app, original.ops, original.transactionId).expect(200);
  await prisma.userPreferenceRecord.update({
    where: { id, identityId },
    data: { payload: payload('light'), revision: 3 },
  });
  const newEdit = { transactionId: randomBytes(32).toString('hex'), ops: patch('auto') };
  const reconnect = await request(createUplinkApp(identityId))
    .put('/api/v1/powersync/crud')
    .send({ transactions: [original, newEdit] })
    .expect(200);
  expect(reconnect.body.data).toEqual(first.body.data);
  expect(reconnect.body.data.transactionIds).toEqual([original.transactionId]);
  // An uncommitted revision conflict rolls the receipt back with the batch.
  for (let attempt = 0; attempt < 2; attempt++) {
    await upload(app, newEdit.ops, newEdit.transactionId).expect(409);
  }
  expect(await prisma.userPreferenceRecord.findUnique({ where: { id } })).toMatchObject({
    revision: 3,
    payload: payload('light'),
  });
});

it('merges a stale local goal upload by server-order LWW (ADR-128)', async () => {
  const { identityId, call } = await createFixture();
  const created = await call('goal_create', {
    idempotencyKey: 'goal-create',
    goal: { name: 'Shared goal' },
  });
  const goal = await prisma.goal.findFirstOrThrow({ where: { identityId } });
  const app = createUplinkApp(identityId);

  // Desktop was offline at the created revision (v1) and edited the same row.
  const localOps = [
    {
      op: 'PATCH',
      type: 'goals',
      id: goal.id,
      data: { name: 'Local offline edit', version: goal.version + 1 },
    },
  ];
  expect(created.result?.isError).toBeUndefined();

  // Cloud MCP wins the race first.
  const cloud = await call('goal_update', {
    idempotencyKey: 'goal-update',
    goalId: goal.id,
    changes: { expectedVersion: goal.version, name: 'Cloud edit' },
  });
  expect(cloud.result?.isError).toBeUndefined();

  // ADR-128: goals merge by field-level LWW in server acceptance order; the
  // late local upload is accepted instead of discarding the batch with 409.
  const merged = await upload(app, localOps);
  expect(merged.status).toBe(200);

  const stored = await prisma.goal.findFirstOrThrow({ where: { id: goal.id } });
  expect(stored.name).toBe('Local offline edit');
  expect(stored.version).toBe(goal.version + 1);
});

it('applies a local upload that is current and merges mixed batches without discarding siblings', async () => {
  const { identityId, call } = await createFixture();
  await call('goal_create', { idempotencyKey: 'g1', goal: { name: 'Shared goal' } });
  const goal = await prisma.goal.findFirstOrThrow({ where: { identityId } });
  const app = createUplinkApp(identityId);

  const accepted = await upload(app, [
    {
      op: 'PATCH',
      type: 'goals',
      id: goal.id,
      data: { name: 'Local wins', version: goal.version + 1 },
    },
  ]);
  expect(accepted.status).toBe(200);

  // The cloud write now loses: its expectedVersion is stale.
  const cloud = await call('goal_update', {
    idempotencyKey: 'g1-update',
    goalId: goal.id,
    changes: { expectedVersion: goal.version, name: 'Cloud edit' },
  });
  expect(cloud.result).toMatchObject({ isError: true });

  const current = await prisma.goal.findFirstOrThrow({ where: { id: goal.id } });
  expect(current).toMatchObject({ name: 'Local wins', version: goal.version + 1 });

  // ADR-128: a stale goal op merges by LWW and never discards its sibling.
  const sibling = await prisma.goal.create({
    data: { id: String(IdentityId.generate()), identityId, name: 'Sibling goal', version: 1 },
  });
  const mixed = await upload(app, [
    {
      op: 'PATCH',
      type: 'goals',
      id: goal.id,
      data: { name: 'Stale again', version: current.version },
    },
    {
      op: 'PATCH',
      type: 'goals',
      id: sibling.id,
      data: { name: 'Sibling local edit', version: 2 },
    },
  ]);
  expect(mixed.status).toBe(200);
  expect((await prisma.goal.findFirstOrThrow({ where: { id: goal.id } })).name).toBe('Stale again');
  expect((await prisma.goal.findFirstOrThrow({ where: { id: sibling.id } })).name).toBe(
    'Sibling local edit',
  );
});

it('commits a Goal tombstone with its sibling, acknowledges retries and ignores late edits', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const goal = await prisma.goal.create({
    data: { id: String(IdentityId.generate()), identityId, name: 'Updated', version: 2 },
  });
  const id = randomBytes(32).toString('hex');
  const ops = [
    { id: goal.id, type: 'goals', op: 'DELETE', old: { identity_id: identityId, version: 1 } },
    {
      id: 'sibling-calendar',
      type: 'schedules',
      op: 'PUT',
      data: { title: 'Meeting', range_kind: 'AllDay', all_day_start: '2026-12-07', version: 1 },
    },
  ];
  await upload(app, ops, id).expect(200);
  await upload(app, [
    {
      id: 'sibling-calendar',
      type: 'schedules',
      op: 'PATCH',
      data: { title: 'Later', version: 2 },
    },
    { id: goal.id, type: 'goals', op: 'PATCH', data: { name: 'Late edit', version: 3 } },
  ]).expect(200);
  const retry = await upload(app, ops, id).expect(200);
  expect(retry.body.data.transactionIds).toEqual([id]);
  expect(await prisma.goal.findUnique({ where: { id: goal.id } })).toMatchObject({
    name: 'Updated',
    version: 3,
    deletedAt: expect.any(Date),
  });
  expect(await prisma.schedule.findUnique({ where: { id: 'sibling-calendar' } })).toMatchObject({
    title: 'Later',
    version: 2,
  });
});

it('merges task plan uplink with the same LWW contract (ADR-128)', async () => {
  const { identityId, call } = await createFixture();
  const created = await call('task_plan_create', {
    idempotencyKey: 'plan-create',
    plan: {
      name: 'Shared plan',
      importance: 'Moderate',
      schedule: {
        kind: 'OneTime',
        date: new Date().toISOString().slice(0, 10),
        timing: { kind: 'AllDay' },
      },
    },
  });
  expect(created.result?.isError).toBeUndefined();
  const plan = await prisma.taskPlan.findFirstOrThrow({ where: { identityId } });
  const app = createUplinkApp(identityId);

  const cloud = await call('task_plan_update', {
    idempotencyKey: 'plan-update',
    planId: plan.id,
    changes: { expectedVersion: plan.version, name: 'Cloud plan' },
  });
  expect(cloud.result?.isError).toBeUndefined();

  const merged = await upload(app, [
    {
      op: 'PATCH',
      type: 'task_plans',
      id: plan.id,
      data: { name: 'Stale local plan', version: plan.version + 1 },
    },
  ]);
  expect(merged.status).toBe(200);
  const stored = await prisma.taskPlan.findFirstOrThrow({ where: { id: plan.id } });
  expect(stored).toMatchObject({ name: 'Stale local plan', version: plan.version + 1 });
});

it('retires only cloud Task reminders, converges desktop receipts, and keeps a single Web InApp result', async () => {
  const identityId = String(IdentityId.generate());
  const foreign = String(IdentityId.generate());
  await seedAccount({ id: identityId });
  await seedAccount({ id: foreign });
  const at = new Date('2026-11-02T09:00:00.000Z');
  let now = at;
  const due = at.getTime() + 1000;
  const readiness = async () => true;
  const cutover = createIsolatedTaskReminderCutover(prisma, readiness, () => now);
  await expect(cutover.activate(identityId)).rejects.toThrow('Notification cutover');
  await prisma.notificationDesktopCutover.create({
    data: { id: identityId, protocolVersion: 1, mode: 'desktop-local', watermark: 0 },
  });
  const plan = await prisma.taskPlan.create({
    data: { id: 'task-plan-1', identityId, name: 'Local task', status: 'Active', schedule: {} },
  });
  const occurrence = await prisma.taskOccurrence.create({
    data: {
      id: 'task-occurrence-1',
      identityId,
      planId: plan.id,
      occurrenceKey: 'occurrence-one',
      scheduleDate: '2026-11-02',
      scheduleTiming: '{"kind":"AllDay"}',
      status: 'Pending',
    },
  });
  for (const [ownerType, handlerKey, status] of [
    ['task.plan', 'task.reminder.fire', 'running'],
    ['goal', 'goal.reminder.fire', 'pending'],
    ['routine', 'routine.fire', 'pending'],
    ['calendar', 'calendar.fire', 'pending'],
  ]) {
    await prisma.scheduledInvocation.create({
      data: {
        id: ownerType,
        identityId,
        ownerType,
        ownerId: plan.id,
        schedulingKey: ownerType,
        handlerKey,
        payloadVersion: 1,
        payload: {},
        runAt: at,
        tags: [],
        maxRetries: 3,
        initialDelayMs: 100,
        maxDelayMs: 100,
        backoffMultiplier: 1,
        priority: 'normal',
        status,
        fencingToken: 2,
        claimToken: status === 'running' ? 'old-claim' : null,
      },
    });
  }
  const repos = createNotificationPrismaRepositories(prisma, undefined, true);
  const app = createUplinkApp(
    identityId,
    createTaskReminderConsumptionUpload(repos.requestedWriter),
  );
  const wrong = createUplinkApp(
    foreign,
    createTaskReminderConsumptionUpload(repos.requestedWriter),
  );
  const fence = createTaskReminderCloudFence(prisma);
  const payload = {
    taskTitle: 'Local task',
    reminderType: 'Absolute' as const,
    reminderUnit: null,
    reminderValue: null,
  };
  const legacy = buildTaskReminderNotificationRequest(
    identityId,
    'legacy-run',
    occurrence.id,
    payload,
  );
  let unblock!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const fire = fence.runCloudReminder(identityId, async (options) => {
    started();
    await held;
    return repos.requestedWriter.enqueueNotificationRequested(legacy, options);
  });
  await entered;
  const switchOwner = cutover.activate(identityId);
  unblock();
  await fire;
  expect(await switchOwner).toEqual(at);
  expect(await cutover.activate(identityId)).toEqual(at);
  expect(await prisma.scheduledInvocation.findUnique({ where: { id: 'task.plan' } })).toMatchObject(
    { status: 'superseded', fencingToken: 3, claimToken: null },
  );
  expect(await prisma.scheduledInvocation.count({ where: { identityId, status: 'pending' } })).toBe(
    3,
  );
  expect(
    await prisma.outboxMessage.findUnique({ where: { id: legacy.operationId } }),
  ).toMatchObject({ status: 'dead_letter', claimId: null });
  const never = async () => {
    throw new Error('retired Task effect executed');
  };
  expect(await fence.runCloudReminder(identityId, never)).toBeNull();
  await fence.runRequestedMaterialization(legacy.envelope, never);

  const owner = { id: plan.id, identityId, type: 'task.plan' };
  const source = fence.scopeCloudProjection({
    listPlanRefs: async () => [{ planId: plan.id, identityId }],
    buildPlanOwner: () => owner,
    buildPlanProjection: never,
  });
  expect(await source.listPlanRefs()).toEqual([]);
  expect(await source.buildPlanProjection(plan.id, identityId)).toEqual({ owner, desired: [] });
  const taskPort = fence.scopeCloudReconcile({
    reconcile: never,
    removeOwner: async (retired) => {
      expect(retired).toEqual(owner);
      return { status: 'succeeded' } as never;
    },
  });
  expect(await taskPort.reconcile(owner, [])).toEqual({ status: 'succeeded' });

  const revision = derivePrefixedId('TaskReminderSchedule', ['immutable-task-revision']);
  const operation = {
    type: 'task_reminder_consumptions',
    op: 'PUT',
    id: derivePrefixedId('TaskReminder', [
      identityId,
      plan.id,
      occurrence.occurrenceKey,
      revision,
      String(due),
    ]),
    data: {
      identity_id: identityId,
      plan_id: plan.id,
      occurrence_id: occurrence.id,
      occurrence_key: occurrence.occurrenceKey,
      schedule_revision: revision,
      due_at: due,
    },
  };
  await upload(wrong, [operation]).expect(403);
  await upload(app, [{ ...operation, op: 'PATCH' }]).expect(403);
  await upload(app, [{ ...operation, data: { ...operation.data, due_at: due - 1 } }]).expect(403);
  await upload(app, [operation]).expect(200);
  await upload(app, [operation]).expect(200);
  expect(await prisma.taskReminderConsumption.count({ where: { identityId } })).toBe(1);
  // Only the pre-switch legacy message entered O3's Desktop request stream.
  expect(await prisma.notificationSyncEvent.count({ where: { identityId } })).toBe(1);
  const worker = createNotificationDurableRuntime({
    notificationRepository: repos.notificationRepository,
    reliableAdapter: repos.reliableAdapter,
    preferenceRepository: repos.notificationPreferenceRepository,
    closureChecker: async () => false,
    userTimeContextPort: time,
    channelCapabilities: [{ channelType: 'InApp', status: 'available' }],
    runRequestedMaterialization: fence.runRequestedMaterialization,
  });
  await worker.tick();
  await worker.tick();
  expect(
    await prisma.notification.count({ where: { identityId, workflowKey: 'task.reminder' } }),
  ).toBe(1);
  expect(
    await prisma.notificationDispatchOutbox.findMany({
      where: { identityId },
      select: { channel: true, status: true },
    }),
  ).toEqual([{ channel: 'InApp', status: 'succeeded' }]);
  const secondRevision = derivePrefixedId('TaskReminderSchedule', ['second-trigger']);
  const secondDue = due + 10;
  const second = {
    ...operation,
    id: derivePrefixedId('TaskReminder', [
      identityId,
      plan.id,
      occurrence.occurrenceKey,
      secondRevision,
      String(secondDue),
    ]),
    data: { ...operation.data, schedule_revision: secondRevision, due_at: secondDue },
  };
  await upload(app, [second]).expect(200);
  await prisma.taskOccurrence.update({
    where: { id: occurrence.id },
    data: { status: 'Completed' },
  });
  await worker.tick();
  await worker.tick();
  expect(
    await prisma.notification.count({ where: { identityId, workflowKey: 'task.reminder' } }),
  ).toBe(1);
  const instant = due + 20;
  await prisma.taskPlan.update({
    where: { id: plan.id },
    data: {
      reminderConfig: JSON.stringify({
        enabled: true,
        triggers: [
          { type: 'Absolute', absoluteTime: instant, relativeValue: null, relativeUnit: null },
        ],
      }),
    },
  });
  await prisma.taskOccurrence.createMany({
    data: ['A', 'B'].map((id, index) => ({
      id,
      identityId,
      planId: plan.id,
      occurrenceKey: plan.id + ':' + id,
      scheduleDate: '2026-11-0' + (index + 3),
      scheduleTiming: '{"kind":"AllDay"}',
      status: 'Pending',
    })),
  });
  const absolute = absoluteTaskReminderIdentity(identityId, plan.id, instant);
  const once = {
    type: 'task_reminder_consumptions',
    op: 'PUT',
    id: absolute.consumptionId,
    data: {
      identity_id: identityId,
      plan_id: plan.id,
      occurrence_id: null,
      occurrence_key: null,
      schedule_revision: absolute.revision,
      due_at: instant,
    },
  };
  await upload(app, [once]).expect(200);
  await worker.tick();
  await worker.tick();
  await prisma.taskOccurrence.update({ where: { id: 'A' }, data: { status: 'Completed' } });
  await upload(app, [once]).expect(200);
  await worker.tick();
  expect(
    await prisma.taskReminderConsumption.findUnique({ where: { id: absolute.consumptionId } }),
  ).toMatchObject({ planId: plan.id, occurrenceId: null, occurrenceKey: null });
  expect(
    await prisma.notification.count({ where: { identityId, workflowKey: 'task.reminder' } }),
  ).toBe(2);
  now = new Date(due + 1000);
  await cutover.rollback(identityId);
  expect(await prisma.taskReminderConsumption.count({ where: { identityId } })).toBe(3);
  expect(await fence.runCloudReminder(identityId, async () => 'legacy restored')).toBe(
    'legacy restored',
  );
  await expect(cutover.activate(identityId)).rejects.toThrow('cannot be reused');
});

it('cuts over Goal independently while retiring a claimed legacy fire and fencing a racing completion', async () => {
  const identityId = String(IdentityId.generate());
  const foreign = String(IdentityId.generate());
  await seedAccount({ id: identityId });
  await seedAccount({ id: foreign });
  const at = new Date('2026-11-02T09:00:00.000Z');
  let now = at;
  const due = +at + 1000;
  const triggerType = 'AbsoluteAt' as const;
  const goal = await prisma.goal.create({
    data: {
      id: derivePrefixedId('IGoalId', ['isolated-goal-reminder']),
      identityId,
      name: 'Local Goal',
      status: 'InProgress',
      reminderConfig: JSON.stringify({
        enabled: true,
        triggers: [due, due + 1].map((value) => ({ type: triggerType, value, enabled: true })),
      }),
    },
  });
  const repos = createNotificationPrismaRepositories(prisma, undefined, true);
  const fence = createGoalReminderCloudFence(prisma);
  const taskFence = createTaskReminderCloudFence(prisma);
  const cutover = createIsolatedGoalReminderCutover(
    prisma,
    async () => true,
    () => now,
  );
  const ownership = { id: goal.id, type: 'goal.goal', identityId };
  const legacy = buildGoalReminderNotificationRequest(identityId, 'legacy-goal', goal, {
    triggerType,
    triggerValue: due,
    target: null,
  });
  await expect(cutover.activate(identityId)).rejects.toThrow('Notification cutover');
  await prisma.notificationDesktopCutover.create({
    data: { id: identityId, protocolVersion: 1, mode: 'desktop-local', watermark: 0 },
  });
  for (const [ownerType, handlerKey] of [
    ['goal.goal', 'goal.reminder.fire'],
    ['task.plan', 'task.reminder.fire'],
    ['routine', 'routine.fire'],
  ]) {
    await prisma.scheduledInvocation.create({
      data: {
        id: ownerType,
        identityId,
        ownerType,
        ownerId: goal.id,
        schedulingKey: ownerType,
        handlerKey,
        payloadVersion: 2,
        payload: {},
        runAt: at,
        tags: [],
        maxRetries: 3,
        initialDelayMs: 100,
        maxDelayMs: 100,
        backoffMultiplier: 1,
        priority: 'normal',
        status: 'running',
        fencingToken: 2,
        claimToken: 'old-claim',
      },
    });
  }
  let entered!: () => void;
  let release!: () => void;
  const fired = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const allow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const registration = createGoalPrismaReminderFireHandler(
    prisma,
    {
      async enqueueNotificationRequested(message, options) {
        entered();
        await allow;
        return repos.requestedWriter.enqueueNotificationRequested(message, options);
      },
    },
    fence.runCloudReminder,
  );
  const context = {
    identityId,
    owner: ownership,
    schedulingKey: 'legacy-goal',
    handlerKey: registration.handlerKey,
    runAt: due,
    payloadVersion: 2,
    payload: {
      goalId: goal.id,
      goalTitle: goal.name,
      reminderTime: due,
      triggerValue: due,
      triggerType,
      start: null,
      target: null,
    },
  };
  const fire = registration.handler.execute(context);
  await fired;
  const switching = cutover.activate(identityId);
  release();
  expect(await fire).toMatchObject({ status: 'succeeded' });
  expect(await switching).toEqual(at);
  expect(await cutover.activate(identityId)).toEqual(at);
  expect(await prisma.scheduledInvocation.findUnique({ where: { id: 'goal.goal' } })).toMatchObject(
    { status: 'superseded', fencingToken: 3, claimToken: null },
  );
  expect(await prisma.scheduledInvocation.count({ where: { identityId, status: 'running' } })).toBe(
    2,
  );
  expect(
    await prisma.outboxMessage.findUnique({ where: { id: legacy.operationId } }),
  ).toMatchObject({ status: 'dead_letter' });
  expect(await registration.handler.execute(context)).toMatchObject({ status: 'skipped' });
  expect(await taskFence.runCloudReminder(identityId, async () => 'Task still enabled')).toBe(
    'Task still enabled',
  );
  const never = async () => {
    throw new Error('retired Goal generation ran');
  };
  await fence.runRequestedMaterialization(legacy.envelope, never);
  const source = fence.scopeCloudProjection({
    listGoalRefs: async () => [{ identityId, goalId: goal.id }],
    buildGoalOwner: () => ownership,
    buildGoalPlan: never,
  });
  expect(await source.listGoalRefs()).toEqual([]);
  expect(await source.buildGoalPlan(goal.id, identityId)).toEqual({
    owner: ownership,
    desired: [],
  });
  const port = fence.scopeCloudReconcile({
    reconcile: never,
    removeOwner: async () => ({ status: 'succeeded' }) as never,
  });
  expect(await port.reconcile(ownership, [])).toEqual({ status: 'succeeded' });

  const handler = createGoalReminderConsumptionUpload(repos.requestedWriter);
  const app = createUplinkApp(identityId, undefined, handler);
  const wrong = createUplinkApp(foreign, undefined, handler);
  function operation(dueAt: number) {
    const revision = derivePrefixedId('GoalReminderSchedule', [String(dueAt)]);
    return {
      type: 'goal_reminder_consumptions',
      op: 'PUT',
      id: derivePrefixedId('GoalReminder', [identityId, goal.id, revision, String(dueAt)]),
      data: {
        identity_id: identityId,
        goal_id: goal.id,
        schedule_revision: revision,
        due_at: dueAt,
        trigger_type: triggerType,
        trigger_value: dueAt,
      },
    };
  }
  await upload(wrong, [operation(due)]).expect(403);
  await upload(app, [{ ...operation(due), op: 'PATCH' }]).expect(403);
  await upload(app, [operation(+at - 1)]).expect(403);
  await upload(app, [operation(due)]).expect(200);
  await upload(app, [operation(due)]).expect(200);
  await upload(app, [
    { ...operation(due), data: { ...operation(due).data, trigger_value: due + 1 } },
  ]).expect(403);
  expect(await prisma.goalReminderConsumption.count({ where: { identityId } })).toBe(1);
  expect(await prisma.notificationSyncEvent.count({ where: { identityId } })).toBe(1);

  let observeCompletionRace: (() => void) | undefined;
  const worker = createNotificationDurableRuntime({
    notificationRepository: repos.notificationRepository,
    reliableAdapter: repos.reliableAdapter,
    preferenceRepository: repos.notificationPreferenceRepository,
    closureChecker: async () => false,
    userTimeContextPort: time,
    channelCapabilities: [{ channelType: 'InApp', status: 'available' }],
    runRequestedMaterialization: (envelope, materialize) => {
      observeCompletionRace?.();
      return fence.runRequestedMaterialization(envelope, materialize);
    },
  });
  await worker.tick();
  await worker.tick();
  expect(
    await prisma.notification.count({ where: { identityId, workflowKey: 'goal.reminder' } }),
  ).toBe(1);
  expect(
    await prisma.notificationDispatchOutbox.findMany({
      where: { identityId },
      select: { channel: true, status: true },
    }),
  ).toEqual([{ channel: 'InApp', status: 'succeeded' }]);
  await upload(app, [operation(due + 1)]).expect(200);
  let completionIsLocked!: () => void;
  const rowUpdated = new Promise<void>((resolve) => {
    completionIsLocked = resolve;
  });
  const consumerEntered = new Promise<void>((resolve) => {
    observeCompletionRace = resolve;
  });
  const completion = prisma.$transaction(async (tx) => {
    await tx.goal.update({
      where: { id: goal.id },
      data: { status: 'Completed', completedAt: new Date(due + 1) },
    });
    completionIsLocked();
    await consumerEntered;
  });
  await rowUpdated;
  await Promise.all([completion, worker.tick()]);
  await worker.tick();
  expect(
    await prisma.notification.count({ where: { identityId, workflowKey: 'goal.reminder' } }),
  ).toBe(1);
  now = new Date(due + 2);
  await cutover.rollback(identityId);
  expect(await prisma.goalReminderConsumption.count({ where: { identityId } })).toBe(2);
  expect(await fence.runCloudReminder(identityId, async () => 'Goal restored')).toBe(
    'Goal restored',
  );
  await expect(cutover.activate(identityId)).rejects.toThrow('cannot be reused');
});

const migration = new URL(
  '../../../../../packages/database/prisma/migrations/profile-import-account-revision.sql',
  import.meta.url,
);
async function backfill() {
  const client = new Client({ connectionString: getTestDatabaseUrl() });
  await client.connect();
  try {
    await client.query(await readFile(migration, 'utf8'));
    await client.query(
      await readFile(
        new URL(
          '../../../../../packages/database/prisma/migrations/profile-import-owner-presence.sql',
          import.meta.url,
        ),
        'utf8',
      ),
    );
  } finally {
    await client.end();
  }
}

async function prepareRevisionFixture() {
  await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS mastra');
  for (const table of ['mastra_threads', 'mastra_messages', 'mastra_workflow_snapshot'])
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS mastra.${table} (id text PRIMARY KEY, "resourceId" text)`,
    );
  await backfill();
}

it('advances the same account revision for MCP, sync, and background writes; rolls back atomically', async () => {
  const { identityId, call } = await createFixture();
  const other = String(IdentityId.generate());
  await seedAccount({ id: other });
  const revision = (owner = identityId) =>
    prisma.$transaction((tx) => lockProfileImportAccountRevision(tx, owner));

  expect(await revision()).toBeNull();
  await prepareRevisionFixture();
  expect(await revision()).toBe('0');
  expect(await revision(other)).toBe('0');
  const laterAccount = String(IdentityId.generate());
  await seedAccount({ id: laterAccount });
  expect(await revision(laterAccount)).toBe('0');

  const created = await call('goal_create', {
    idempotencyKey: 'o6-account-revision-goal',
    goal: { name: 'MCP Goal' },
  });
  expect(created.result?.isError).toBeUndefined();
  const goal = await prisma.goal.findFirstOrThrow({ where: { identityId } });
  expect(await revision()).toBe('1');
  await upload(createUplinkApp(identityId), [
    {
      op: 'PATCH',
      type: 'goals',
      id: goal.id,
      data: { name: 'PowerSync Goal', version: goal.version + 1 },
    },
  ]).expect(200);
  expect(await revision()).toBe('2');
  await prisma.$executeRaw`UPDATE goals SET name = name WHERE id = ${goal.id}`;
  expect(await revision()).toBe('2');

  await prisma.keyResult.create({
    data: {
      id: 'revision-key-result',
      identityId,
      goalId: goal.id,
      title: 'Child',
      aggregationMethod: 'Sum',
      targetValue: 10,
    },
  });
  expect(await revision()).toBe('3');
  await expect(
    prisma.$transaction(async (tx) => {
      await tx.keyResult.update({
        where: { id: 'revision-key-result' },
        data: { currentValue: 4 },
      });
      expect(await lockProfileImportAccountRevision(tx, identityId)).toBe('4');
      throw new Error('rollback O6 revision');
    }),
  ).rejects.toThrow('rollback O6 revision');
  expect(await revision()).toBe('3');

  await prisma.habit.create({
    data: { id: 'revision-habit', identityId, name: 'Habit' },
  });
  await prisma.habitOccurrence.create({
    data: { id: 'revision-occurrence', habitId: 'revision-habit', occurrenceDate: new Date() },
  });
  await prisma.habitCheckIn.create({
    data: { id: 'revision-check-in', occurrenceId: 'revision-occurrence', checkedAt: new Date() },
  });
  expect(await revision()).toBe('6');

  await prisma.$executeRaw`INSERT INTO mastra.mastra_messages (id, "resourceId") VALUES ('revision-message', ${identityId})`;
  try {
    expect(await revision()).toBe('7');
    await prisma.$executeRaw`UPDATE mastra.mastra_messages SET "resourceId" = ${other} WHERE id = 'revision-message'`;
    expect(await revision()).toBe('8');
    expect(await revision(other)).toBe('1');
  } finally {
    await prisma.$executeRaw`DELETE FROM mastra.mastra_messages WHERE id = 'revision-message'`;
  }
  expect(await revision(other)).toBe('2');

  // A drifted schema or disabled writer must never present an old revision as safe.
  await prisma.$executeRaw`CREATE TABLE public.unclassified_archive_child (id text PRIMARY KEY)`;
  try {
    expect(await revision()).toBeNull();
    await backfill();
    expect(
      await prisma.profileImportAccountRevision.findUnique({ where: { id: identityId } }),
    ).toMatchObject({ revision: 9n, coverageVersion: null });
  } finally {
    await prisma.$executeRaw`DROP TABLE public.unclassified_archive_child`;
  }
  expect(await revision()).toBeNull(); // Removing the gap alone cannot re-prove it.
  await backfill();
  expect(await revision()).toBe('10');
  await prisma.$executeRaw`ALTER TABLE goal_records DISABLE TRIGGER profile_import_revision_observe`;
  try {
    expect(await revision()).toBeNull();
  } finally {
    await backfill();
  }
  expect(await revision()).toBe('11');

  // A lock acquired for a conditional upload serializes an unrelated
  // background child mutation even though that writer never calls the API.
  let release!: () => void;
  let entered!: () => void;
  let writerPid: number | undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const command = prisma.$transaction(
    async (tx) => {
      const value = await lockProfileImportAccountRevision(tx, identityId);
      entered();
      await hold;
      return value;
    },
    { timeout: 10_000 },
  );
  let write: Promise<unknown> | undefined;
  try {
    await held;
    write = prisma.$transaction(
      async (tx) => {
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        writerPid = backend?.pid;
        await tx.keyResult.update({
          where: { id: 'revision-key-result' },
          data: { currentValue: 5 },
        });
      },
      { timeout: 10_000 },
    );
    await expect
      .poll(
        async () => {
          if (!writerPid) return false;
          const [wait] = await prisma.$queryRaw<{ blocked: boolean }[]>`
        SELECT cardinality(pg_blocking_pids(${writerPid}::int)) > 0 AS blocked
      `;
          return wait?.blocked;
        },
        { timeout: 2000 },
      )
      .toBe(true);
    release();
    await expect(command).resolves.toBe('11');
    await write;
    expect(await revision()).toBe('12');
  } finally {
    release();
    await Promise.allSettled([command, write]);
  }
});

it('accepts versioned sync as a single insert-only batch, with scoped, durable idempotent receipts', async () => {
  await prepareRevisionFixture();
  const { identityId, call } = await createFixture();
  const other = String(IdentityId.generate());
  await seedAccount({ id: other });
  const allowed = createUplinkApp(identityId, undefined, undefined, true);
  const contextOff = createUplinkApp(identityId);
  const wrong = createUplinkApp(other, undefined, undefined, true);
  const current = async () =>
    (
      await prisma.profileImportAccountRevision.findUniqueOrThrow({
        where: { id: identityId },
      })
    ).revision.toString();
  const send = (app: Express, payload: object) =>
    request(app).put('/api/v1/powersync/crud').send(payload);
  const put = (type: string, id: string, data: Record<string, unknown>) => ({
    op: 'PUT',
    type,
    id,
    data,
  });
  const goal = (id: string) =>
    put('goals', id, { name: id, status: 'Planned', version: 1, identity_id: identityId });
  const input = (batchId: string, expectedRevision: string, ops: ReturnType<typeof put>[]) => ({
    profileImport: { protocolVersion: 1, batchId, expectedRevision, sourceDigest: 'a'.repeat(64) },
    transactions: [{ ops }],
  });
  const expected = await current();
  const original = input('portable-batch-1', expected, [
    goal('batch-goal'),
    put('labels', 'batch-label', { name: 'Batch Label' }),
    put('goal_labels', 'batch-edge', { goal_id: 'batch-goal', label_id: 'batch-label' }),
  ]);
  await send(contextOff, original).expect(403);
  await send(allowed, { ...original, profileImport: null }).expect(400);
  await send(wrong, original).expect(400);
  expect(await prisma.goal.count()).toBe(0);
  expect(await prisma.profileImportSyncReceipt.count()).toBe(0);

  const beforeFailures = await current();
  // A natural-key collision after the first two writes must roll everything back.
  await send(
    allowed,
    input('portable-duplicate', beforeFailures, [
      goal('must-roll-back'),
      put('labels', 'candidate-label', { name: 'new label' }),
      put('labels', 'duplicate-label', { name: 'NEW LABEL' }),
    ]),
  ).expect(409);
  await send(
    allowed,
    input('portable-malformed', beforeFailures, [
      goal('invalid-second-row'),
      put('goals', 'invalid-goal', { version: 1 }),
    ]),
  ).expect(400);
  await send(
    allowed,
    input('portable-foreign-link', beforeFailures, [
      goal('invalid-child-link'),
      put('task_occurrences', 'foreign-child', { plan_id: 'not-in-batch' }),
    ]),
  ).expect(400);
  expect(await current()).toBe(beforeFailures);
  expect(await prisma.label.findUnique({ where: { id: 'candidate-label' } })).toBeNull();
  expect(
    await prisma.goal.findMany({
      where: {
        id: {
          in: [
            'different-row',
            'stale-row',
            'must-roll-back',
            'invalid-second-row',
            'invalid-child-link',
          ],
        },
      },
    }),
  ).toEqual([]);
  expect(await prisma.profileImportSyncReceipt.count()).toBe(0);

  const first = await send(allowed, original).expect(200);
  const receipt = (first.body.data as { profileImportReceipt: Record<string, unknown> })
    .profileImportReceipt;
  expect(receipt).toMatchObject({
    batchId: 'portable-batch-1',
    expectedRevision: expected,
    operationCount: 3,
  });
  expect(receipt.acceptedRevision).toBe(await current());
  expect(await prisma.goalLabel.count({ where: { identityId } })).toBe(1);
  const mcp = await call('goal_create', {
    idempotencyKey: 'after-import-receipt',
    goal: { name: 'Unrelated cloud write between retries' },
  });
  expect(mcp.result?.isError).toBeUndefined();
  expect(await current()).not.toBe(receipt.acceptedRevision);

  // Stable operations digest ignores JSON object order and returns the
  // original acceptance even when a separate writer has advanced the target.
  const reordered = input('portable-batch-1', expected, [
    put('goals', 'batch-goal', {
      identity_id: identityId,
      version: 1,
      status: 'Planned',
      name: 'batch-goal',
    }),
    ...original.transactions[0]!.ops.slice(1),
  ]);
  expect((await send(allowed, reordered).expect(200)).body.data.profileImportReceipt).toEqual(
    receipt,
  );
  const changed = await send(
    allowed,
    input('portable-batch-1', expected, [goal('different-row')]),
  ).expect(409);
  expect(changed.body.error.context.code).toBe('IMPORT_REQUEST_CONFLICT');
  const stale = await send(allowed, input('portable-stale', expected, [goal('stale-row')])).expect(
    409,
  );
  expect(stale.body.error.context.code).toBe('TARGET_CHANGED');

  const filled = await send(
    allowed,
    input('new-after-acceptance', await current(), [goal('must-stay-absent')]),
  ).expect(409);
  expect(filled.body.error.context.code).toBe('TARGET_NOT_EMPTY');
  expect(await prisma.goal.findUnique({ where: { id: 'must-stay-absent' } })).toBeNull();

  const competing = await createFixture();
  const competingApp = createUplinkApp(competing.identityId, undefined, undefined, true);
  const competingRevision = await prisma.$transaction((tx) =>
    lockProfileImportAccountRevision(tx, competing.identityId),
  );
  expect(competingRevision).not.toBeNull();
  const compete = (id: string) => put('goals', id, { name: id, status: 'Planned', version: 1 });
  const races = await Promise.all([
    send(competingApp, input('concurrent-batch-a', competingRevision!, [compete('competing-a')])),
    send(competingApp, input('concurrent-batch-b', competingRevision!, [compete('competing-b')])),
  ]);
  expect(races.map((res) => res.status).sort()).toEqual([200, 409]);
  expect(await prisma.goal.count({ where: { id: { in: ['competing-a', 'competing-b'] } } })).toBe(
    1,
  );
  expect(await prisma.profileImportSyncReceipt.count()).toBe(2);

  const mcpRace = await createFixture();
  const raceApp = createUplinkApp(mcpRace.identityId, undefined, undefined, true);
  const raceRevision = await prisma.$transaction((tx) =>
    lockProfileImportAccountRevision(tx, mcpRace.identityId),
  );
  expect(raceRevision).not.toBeNull();
  const [ordinary, conditional] = await Promise.all([
    mcpRace.call('goal_create', {
      idempotencyKey: 'mcp-versus-conditional',
      goal: { name: 'Concurrent MCP' },
    }),
    send(
      raceApp,
      input('portable-mcp-race', raceRevision!, [
        compete('race-root'),
        put('task_plans', 'race-task', {
          name: 'Task with canonical schedule',
          status: 'Active',
          version: 1,
          schedule: JSON.stringify({
            kind: 'OneTime',
            date: '2026-12-05',
            timing: { kind: 'AllDay' },
          }),
        }),
        put('schedules', 'race-calendar', {
          title: 'Calendar entry',
          range_kind: 'AllDay',
          all_day_start: '2026-12-05',
          version: 1,
        }),
      ]),
    ),
  ]);
  expect(ordinary.result?.isError).toBeUndefined();
  expect([200, 409]).toContain(conditional.status);
  const accepted = conditional.status === 200;
  expect(Boolean(await prisma.goal.findUnique({ where: { id: 'race-root' } }))).toBe(accepted);
  expect(Boolean(await prisma.taskPlan.findUnique({ where: { id: 'race-task' } }))).toBe(accepted);
  expect(Boolean(await prisma.schedule.findUnique({ where: { id: 'race-calendar' } }))).toBe(
    accepted,
  );
  expect(await prisma.profileImportSyncReceipt.count()).toBe(accepted ? 3 : 2);
});

it('keeps an executed cloud occurrence and its attempt while accepting a reissued key and paired local execution', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const runAt = '2026-11-29T00:00:00.000Z';
  const initial = {
    owner_type: 'task.plan',
    owner_id: 'plan',
    scheduling_key: 'reminder',
    handler_key: 'task.reminder.fire',
    payload_version: 1,
    payload: '{}',
    run_at: runAt,
    source_revision: '1',
    max_retries: 2,
    initial_delay_ms: 500,
    max_delay_ms: 1000,
    backoff_multiplier: 2,
    priority: 'normal',
    tags: '[]',
    status: 'pending',
    attempt_count: 0,
    fencing_token: 0,
  };
  const type = 'scheduled_invocations';
  const cloud = { type, id: 'cloud' };
  await upload(app, [{ ...cloud, op: 'PUT', data: initial }]).expect(200);
  const scheduler = createSchedulerPrismaRepositories(prisma).scheduledInvocationRepository;
  const claim = { identityId, invocationId: cloud.id, claimToken: 'worker' };
  const now = Date.parse(runAt);
  const started = await scheduler.claimAndStart({ ...claim, now, claimExpiresAt: now + 30000 });
  expect(started?.attempt.attemptNumber).toBe(1);
  await scheduler.completeAttempt({
    ...claim,
    fencingToken: 1,
    attemptNumber: 1,
    finishedAt: now + 1000,
    outcome: 'succeeded',
    status: 'succeeded',
    nextAttemptAt: null,
  });
  const old = {
    status: 'pending',
    run_at: runAt,
    source_revision: '1',
    attempt_count: 0,
    fencing_token: 0,
  };
  const local = { type, id: 'local' };
  await upload(app, [
    { ...cloud, op: 'PATCH', old, data: { status: 'superseded', fencing_token: 1 } },
    { ...cloud, op: 'PUT', data: initial },
    { op: 'DELETE', type: 'invocation_attempts', id: started!.attempt.id },
    {
      ...local,
      op: 'PUT',
      data: {
        ...initial,
        scheduling_key: 'reminder:rev2',
        source_revision: '2',
        tags: '["execution-domain:local"]',
      },
    },
  ]).expect(200);
  expect(
    await prisma.scheduledInvocation.findUnique({
      where: { id: cloud.id },
      include: { attempts: true },
    }),
  ).toMatchObject({
    status: 'succeeded',
    attempts: [{ outcome: 'succeeded', claimToken: 'worker' }],
  });

  const lease = { claim_token: 'desktop', fencing_token: 1 };
  const running = {
    ...lease,
    status: 'running',
    attempt_count: 1,
    claim_expires_at: new Date(now + 30000).toISOString(),
  };
  const attempt = { id: deriveInvocationAttemptId(local.id, 1), type: 'invocation_attempts' };
  const base = { ...old, source_revision: '2' };
  await upload(app, [
    { ...local, op: 'PATCH', old: base, data: running },
    {
      ...attempt,
      op: 'PUT',
      data: {
        ...lease,
        invocation_id: local.id,
        attempt_number: 1,
        started_at: runAt,
        outcome: 'timeout',
      },
    },
  ]).expect(200);
  await upload(app, [
    {
      ...local,
      op: 'PATCH',
      old: { ...base, ...running },
      data: { status: 'succeeded', claim_token: null, claim_expires_at: null },
    },
    {
      ...attempt,
      op: 'PATCH',
      data: { finished_at: new Date(now + 2000).toISOString(), outcome: 'succeeded' },
    },
  ]).expect(200);
  expect(
    await prisma.scheduledInvocation.findUnique({
      where: { id: local.id },
      include: { attempts: true },
    }),
  ).toMatchObject({
    status: 'succeeded',
    attemptCount: 1,
    fencingToken: 1,
    attempts: [{ outcome: 'succeeded', claimToken: 'desktop' }],
  });
});

it('rolls back both label links and the inbox receipt until the offline owner adopts the winning id', async () => {
  const { identityId } = await createFixture();
  const app = createUplinkApp(identityId);
  const labels = new LabelService(new PrismaLabelRepository(prisma), {
    clock: { now: () => Date.now() },
  });
  const existing = await labels.create({ identityId, name: 'Office', color: '#aabbcc' });
  await labels.update({ identityId, labelId: existing.id, name: 'Work' });
  await prisma.goal.create({ data: { id: 'g', identityId, name: 'Goal', status: 'InProgress' } });
  await prisma.taskPlan.create({
    data: { id: 't', identityId, name: 'Task', status: 'Active', schedule: {} },
  });
  const pending = (labelId: string) => [
    {
      op: 'PUT',
      type: 'schedules',
      id: 'calendar',
      data: { title: 'Sibling', range_kind: 'AllDay', all_day_start: '2026-12-07', version: 1 },
    },
    {
      op: 'PUT',
      type: 'labels',
      id: labelId,
      data: { identity_id: identityId, name: 'WORK', normalized_name: 'work' },
    },
    {
      op: 'PUT',
      type: 'goal_labels',
      id: identityId + ':g:' + labelId,
      data: { identity_id: identityId, goal_id: 'g', label_id: labelId },
    },
    {
      op: 'PUT',
      type: 'task_labels',
      id: identityId + ':t:' + labelId,
      data: { identity_id: identityId, task_plan_id: 't', label_id: labelId },
    },
  ];
  const transactionId = randomBytes(32).toString('hex');
  const conflict = await upload(app, pending('offline'), transactionId).expect(409);
  expect(conflict.body.error.context).toMatchObject({
    code: 'label_identity_conflict',
    identityId,
    rowId: 'offline',
    canonicalId: existing.id,
    normalizedName: 'work',
  });
  expect(await prisma.schedule.count({ where: { identityId } })).toBe(0);
  expect(await prisma.inboxReceipt.count({ where: { consumer: 'powersync-crud' } })).toBe(0);
  const retryId = randomBytes(32).toString('hex');
  await upload(app, pending(existing.id), retryId).expect(200);
  await upload(app, pending(existing.id), retryId).expect(200);
  expect(
    await prisma.label.findMany({
      where: { identityId },
      include: { goalLinks: true, taskLinks: true },
    }),
  ).toMatchObject([
    {
      id: existing.id,
      name: 'Work',
      color: '#aabbcc',
      goalLinks: [{ goalId: 'g' }],
      taskLinks: [{ taskPlanId: 't' }],
    },
  ]);
  expect(await prisma.schedule.count({ where: { identityId } })).toBe(1);
  expect(await prisma.inboxReceipt.count({ where: { consumer: 'powersync-crud' } })).toBe(1);
});
