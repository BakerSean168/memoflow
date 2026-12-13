import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { IdentityId } from '@memoflow/utils/domain';
import { createTimeContext } from '@memoflow/time';
import { FakeTimer } from '@memoflow/patterns/scheduler';
import {
  buildSchedulingKey,
  type ScheduledIntent,
  type ScheduledInvocationContext,
  type SchedulingOwner,
} from '@memoflow/schedule-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import {
  NotificationCategory,
  NotificationType,
  type NotificationRequested,
} from '@memoflow/notification-contracts';
import {
  ReminderTimeUnit,
  TaskOccurrenceStatus,
  TaskReminderType,
  TaskPlanStatus,
} from '@memoflow/task-contracts';
import { GoalStatus, ReminderTriggerType } from '@memoflow/goal-contracts';
import { requireYmd } from '@memoflow/shared-primitives';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  buildTaskReminderOperationId,
  createTaskReminderScheduledHandlerRegistration,
} from '@memoflow/task/schedule-execution';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  buildGoalReminderOperationId,
  createGoalReminderFireHandler,
} from '@memoflow/goal/schedule-execution';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { GOAL_REMINDER_PAYLOAD_VERSION } from '@memoflow/goal/schedule-projection';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  TASK_REMINDER_PAYLOAD_VERSION,
  TASK_SCHEDULING_OWNER_TYPE,
} from '@memoflow/task/schedule-projection';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  ROUTINE_WALLCLOCK_HANDLER_KEY,
  ROUTINE_WALLCLOCK_PAYLOAD_VERSION,
  buildRoutineWallClockPayload,
  createRoutinePrismaScheduleExecutionDeps,
  createRoutineWallClockExecutionSource,
  createRoutineWallClockScheduledHandler,
} from '@memoflow/routine/schedule-execution/routine';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { ROUTINE_SCHEDULING_OWNER_TYPE } from '@memoflow/routine/schedule-projection/routine';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  buildRoutineOccurrenceNotificationRequest,
  createRoutineOccurrenceNotificationWriter,
  isRetiredRoutineReminderRequest,
} from '@memoflow/routine/server';
import { createScheduleOrchestrationModule } from '@memoflow/schedule-orchestration';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createGoalPrismaScheduleProjectionSource } from '@memoflow/goal/schedule-projection';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createTaskPrismaRepositories } from '@memoflow/task';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createTaskPrismaScheduleProjectionSource } from '@memoflow/task/schedule-projection';
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  ScheduledHandlerRegistry,
  ScheduledInvocationQueue,
  createSchedulerPrismaRepositories,
  createScheduledInvocationSchedulingPort,
} from '@memoflow/scheduler';
import { NotificationRequestedPrismaWriterAdapter } from '../notification-requested-writer.prisma.adapter';
import { NotificationPrismaRepository } from '../notification-prisma.repository';
import { NotificationPreferencePrismaRepository } from '../notification-preference-prisma.repository';
import { NotificationReliableOperationPrismaAdapter } from '../notification-reliable-operation-prisma.adapter';
import {
  createNotificationRuntimeContribution,
  type NotificationReliableOperationPort,
} from '../../../runtime/notification.runtime';
import { RealInAppChannelDeliverer } from '../../deliverers/real-channel-deliverers';
import {
  cleanAll,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';

const FIXTURE_D_OCCURRENCE_KEY = 'TaskPlanId_wave3-d:2026-08-10';

const FIXTURE_D = {
  planId: 'TaskPlanId_wave3-d',
  occurrenceId: 'TaskOccurrenceId_wave3-d',
  occurrenceKey: FIXTURE_D_OCCURRENCE_KEY,
  runAt: Date.parse('2026-08-10T08:45:00.000Z'),
  schedulingKey: buildSchedulingKey('task.reminder', FIXTURE_D_OCCURRENCE_KEY, 'relative:1:Days'),
  anchorTime: 1_704_000_000_000,
} as const;

const FIXTURE_E = {
  goalId: 'GoalId_wave3-e',
  runAt: Date.parse('2026-08-10T08:45:00.000Z'),
  schedulingKey: 'GoalId_wave3-e|2026-08-10T08:45:00.000Z',
} as const;

const FIXTURE_F = {
  routineId: 'RoutineId_wave3-f',
  version: 3,
  firstOccurrenceAt: Date.parse('2026-08-25T15:30:00.000Z'),
  nextOccurrenceAt: Date.parse('2026-08-26T15:30:00.000Z'),
} as const;

const TEST_NOTIFICATION_TIME_CONTEXT = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
const TEST_USER_TIME_CONTEXT_PORT = {
  getUserTimeContext: async () => TEST_NOTIFICATION_TIME_CONTEXT,
};

describe('Wave 3 vertical: persisted projection -> Scheduler wake -> handler -> Notification Fact (WAVE3-0002)', () => {
  let prisma: ReturnType<typeof getPrisma>;
  let reliableAdapter: NotificationReliableOperationPrismaAdapter;
  let notificationRepo: NotificationPrismaRepository;
  let preferenceRepo: NotificationPreferencePrismaRepository;
  let writer: NotificationRequestedPrismaWriterAdapter;
  let identityId: string;

  beforeEach(async () => {
    prisma = await getPrisma();
    await cleanAll();
    identityId = IdentityId.generate();
    await seedAccount({ id: identityId });

    reliableAdapter = new NotificationReliableOperationPrismaAdapter(prisma);
    notificationRepo = new NotificationPrismaRepository(prisma);
    preferenceRepo = new NotificationPreferencePrismaRepository(prisma);
    writer = new NotificationRequestedPrismaWriterAdapter(prisma);
  });

  afterAll(async () => {
    if (prisma) {
      await cleanAll();
      await disconnectPrisma();
    }
  });

  function buildNotificationRuntime(options?: {
    runRequestedMaterialization?: (
      envelope: NotificationRequested,
      materialize: () => Promise<void>,
    ) => Promise<void>;
  }) {
    return createNotificationRuntimeContribution({
      userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
      environment: 'test',
      ownerToken: `worker-${randomUUID()}`,
      repository: notificationRepo,
      preferenceRepository: preferenceRepo,
      closureChecker: async () => false,
      reliableAdapter: reliableAdapter as NotificationReliableOperationPort,
      deliverer: new RealInAppChannelDeliverer(notificationRepo),
      ...(options?.runRequestedMaterialization
        ? { runRequestedMaterialization: options.runRequestedMaterialization }
        : {}),
    });
  }

  async function seedRoutineDefinition() {
    await prisma.routineDefinition.create({
      data: {
        id: FIXTURE_F.routineId,
        identityId,
        name: '晚间熄灯',
        description: '屋内灯光关闭，进入休息时间。',
        enabled: true,
        triggerJson: JSON.stringify({
          type: 'WallClock',
          timingOwner: 'scheduler',
          localTime: '23:30',
          timeZone: 'Asia/Shanghai',
          recurrence: {
            startDate: '2026-08-25',
            frequency: 'daily',
            interval: 1,
            byWeekday: [],
            count: null,
            until: null,
          },
        }),
        version: FIXTURE_F.version,
        createdAt: new Date(Date.parse('2026-08-01T00:00:00.000Z')),
        updatedAt: new Date(Date.parse('2026-08-24T00:00:00.000Z')),
      },
    });
  }

  async function reconcileOwner(owner: SchedulingOwner, desired: readonly ScheduledIntent[]) {
    const repo = createSchedulerPrismaRepositories(prisma).scheduledInvocationRepository;
    const schedulingPort = createScheduledInvocationSchedulingPort(repo);
    const receipt = await schedulingPort.reconcile(owner, desired);
    expect(receipt.status).toBe('succeeded');
    return repo;
  }

  async function executeCanonicalInvocation(
    repo: ReturnType<typeof createSchedulerPrismaRepositories>['scheduledInvocationRepository'],
    registry: ScheduledHandlerRegistry,
  ) {
    return drainCanonicalInvocationToStatus(repo, registry, 'succeeded');
  }

  async function drainCanonicalInvocationToStatus(
    repo: ReturnType<typeof createSchedulerPrismaRepositories>['scheduledInvocationRepository'],
    registry: ScheduledHandlerRegistry,
    expectedStatus: 'succeeded' | 'dead_letter',
  ) {
    const timer = new FakeTimer(Date.now());
    const due = await repo.findDue(timer.now());
    expect(due).toHaveLength(1);
    const invocation = due[0]!;
    const queue = new ScheduledInvocationQueue({
      repository: repo,
      handlerRegistry: registry,
      timer,
      workerId: 'wave3-integration',
    });

    await queue.start();
    timer.tick(0);

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const persisted = await repo.findById(invocation.id);
      if (persisted?.status === expectedStatus) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    queue.stop();

    const persisted = await repo.findById(invocation.id);
    expect(persisted?.status).toBe(expectedStatus);
    return prisma.invocationAttempt.findFirstOrThrow({
      where: { invocationId: invocation.id },
      orderBy: { attemptNumber: 'desc' },
    });
  }

  it('D: Task projection persisted -> Scheduler wake -> task.reminder.fire -> Notification Fact', async () => {
    const planId = FIXTURE_D.planId;
    const occurrenceId = FIXTURE_D.occurrenceId;
    const owner: SchedulingOwner = { identityId, type: TASK_SCHEDULING_OWNER_TYPE, id: planId };
    const reminderTime = FIXTURE_D.anchorTime - 24 * 60 * 60 * 1000;
    const payload = {
      planId,
      occurrenceId,
      occurrenceKey: FIXTURE_D.occurrenceKey,
      taskTitle: 'Ship R07',
      reminderType: TaskReminderType.Relative,
      wallClock: '2026-08-10:At:09:00',
      reminderValue: 1,
      reminderUnit: ReminderTimeUnit.Days,
      reminderAbsoluteTime: null,
      anchorTime: FIXTURE_D.anchorTime,
      reminderTime,
    };
    const intent: ScheduledIntent = {
      schedulingKey: FIXTURE_D.schedulingKey,
      handlerKey: 'task.reminder.fire',
      runAt: FIXTURE_D.runAt,
      payloadVersion: TASK_REMINDER_PAYLOAD_VERSION,
      payload,
    };

    // Persisted projection: the neutral Scheduler owns the Task template's reminder.
    const repo = await reconcileOwner(owner, [intent]);

    // The stale-owner enumeration surface observes the persisted Task owner.
    const owners = await repo.listOwnersByType(TASK_SCHEDULING_OWNER_TYPE);
    expect(owners).toContainEqual(owner);
    const persisted = await repo.findByOwner(owner);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.runAt).toBe(FIXTURE_D.runAt);

    // Scheduler wake + registry dispatch to the real Task handler.
    const registry = new ScheduledHandlerRegistry();
    registry.register(
      createTaskReminderScheduledHandlerRegistration({
        taskOccurrenceRepository: {
          findByPlanId: async () => [],
          findByIdForIdentity: async () => ({
            id: occurrenceId,
            identityId,
            planId,
            occurrenceKey: FIXTURE_D.occurrenceKey,
            status: TaskOccurrenceStatus.Pending,
            scheduleDate: '2026-08-10',
            scheduleSnapshot: { timing: { kind: 'At', time: '09:00' } },
            deletedAt: null,
          }),
        },
        taskPlanRepository: {
          findByIdForIdentity: async () => ({
            toServerDTO: () => ({
              id: planId,
              identityId,
              name: 'Ship R07',
              status: TaskPlanStatus.Active,
              deletedAt: null,
              reminderConfig: {
                enabled: true,
                triggers: [
                  {
                    type: TaskReminderType.Relative,
                    relativeValue: 1,
                    relativeUnit: ReminderTimeUnit.Days,
                    absoluteTime: null,
                  },
                ],
              },
            }),
          }),
        },
        notificationRequestedWriter: writer,
      }),
    );
    await executeCanonicalInvocation(repo, registry);

    // The handler's only output is the durable NotificationRequested envelope.
    const opId = buildTaskReminderOperationId(FIXTURE_D.schedulingKey);
    const shared = await prisma.outboxMessage.findUniqueOrThrow({ where: { id: opId } });
    expect(shared.messageType).toBe('notification.requested');
    expect(shared.status).toBe('pending');

    // Notification runtime consumes the envelope into exactly ONE Task Fact.
    const runtime = buildNotificationRuntime();
    await runtime.tick();

    const fact = await prisma.notification.findFirstOrThrow({
      where: { identityId, idempotencyKey: shared.idempotencyKey! },
    });
    expect(fact.workflowKey).toBe('task.reminder');
    expect(fact.type).toBe(NotificationType.Reminder);
    expect(fact.category).toBe(NotificationCategory.Task);
    expect(fact.relatedEntityType).toBe('Task');
    expect(fact.relatedEntityId).toBe(occurrenceId);
    expect(
      await prisma.notification.count({
        where: { identityId, idempotencyKey: shared.idempotencyKey! },
      }),
    ).toBe(1);
  });

  it('keeps an absolute Task reminder terminal when the earliest pending occurrence changes', async () => {
    const at = Date.now() - 1000;
    const planId = 'ITaskPlanId_' + randomUUID();
    const plan = await prisma.taskPlan.create({
      data: {
        id: planId,
        identityId,
        name: 'Standup',
        importance: 'Moderate',
        status: 'Active',
        schedule: {
          kind: 'Recurring',
          startDate: '2026-08-10',
          timing: { kind: 'AllDay' },
          recurrence: { frequency: 'Daily', interval: 1, byWeekday: [], end: { kind: 'Never' } },
        },
        reminderConfig: JSON.stringify({
          enabled: true,
          triggers: [
            { type: 'Absolute', absoluteTime: at, relativeValue: null, relativeUnit: null },
          ],
        }),
      },
    });
    const ids = ['ITaskOccurrenceId_' + randomUUID(), 'ITaskOccurrenceId_' + randomUUID()];
    await prisma.taskOccurrence.createMany({
      data: ids.map((id, index) => ({
        id,
        identityId,
        planId,
        status: 'Pending',
        occurrenceKey: planId + ':2026-08-' + (10 + index),
        scheduleDate: '2026-08-' + (10 + index),
        scheduleTiming: '{"kind":"AllDay"}',
      })),
    });
    const source = createTaskPrismaScheduleProjectionSource(prisma, TEST_USER_TIME_CONTEXT_PORT);
    const before = await source.buildPlanProjection(plan.id, identityId);
    const repo = await reconcileOwner(before.owner, before.desired);
    const registry = new ScheduledHandlerRegistry();
    const { taskPlanRepository, taskOccurrenceRepository } = createTaskPrismaRepositories(prisma);
    registry.register(
      createTaskReminderScheduledHandlerRegistration({
        taskPlanRepository,
        taskOccurrenceRepository,
        notificationRequestedWriter: writer,
      }),
    );
    await executeCanonicalInvocation(repo, registry);
    const first = (await taskOccurrenceRepository.findByIdForIdentity(identityId, ids[0]!))!;
    first.complete();
    await taskOccurrenceRepository.save(first);
    const after = await source.buildPlanProjection(plan.id, identityId);
    await reconcileOwner(after.owner, after.desired);
    expect(await repo.findByOwner(before.owner)).toMatchObject([
      { status: 'succeeded', schedulingKey: before.desired[0]!.schedulingKey },
    ]);
    expect(await repo.findDue(Date.now())).toEqual([]);
    await buildNotificationRuntime().tick();
    expect(
      await prisma.notification.count({ where: { identityId, workflowKey: 'task.reminder' } }),
    ).toBe(1);
  });

  it('E: Goal projection persisted -> Scheduler wake -> goal.reminder.fire -> Notification Fact', async () => {
    const goalId = FIXTURE_E.goalId;
    const owner: SchedulingOwner = { identityId, type: 'goal.goal', id: goalId };
    const payload = {
      goalId,
      goalTitle: 'Ship R06',
      triggerType: ReminderTriggerType.RemainingDays,
      triggerValue: 3,
      startDate: requireYmd('2026-02-01'),
      target: { kind: 'day' as const, date: requireYmd('2026-09-01') },
      reminderTime: FIXTURE_E.runAt,
    };
    const intent: ScheduledIntent = {
      schedulingKey: FIXTURE_E.schedulingKey,
      handlerKey: 'goal.reminder.fire',
      runAt: FIXTURE_E.runAt,
      payloadVersion: GOAL_REMINDER_PAYLOAD_VERSION,
      payload,
    };

    const repo = await reconcileOwner(owner, [intent]);

    const owners = await repo.listOwnersByType('goal.goal');
    expect(owners).toContainEqual(owner);

    const registry = new ScheduledHandlerRegistry();
    registry.register(
      createGoalReminderFireHandler({
        goalRepository: {
          findByIdForIdentity: async () => ({
            toServerDTO: () => ({
              id: goalId,
              identityId,
              name: 'Ship R06',
              summary: null,
              status: GoalStatus.InProgress,
              deletedAt: null,
              archivedAt: null,
              completedAt: null,
              reminderConfig: {
                enabled: true,
                triggers: [
                  { type: ReminderTriggerType.RemainingDays, value: 3, enabled: true },
                  { type: ReminderTriggerType.TimeProgressPercentage, value: 30, enabled: true },
                ],
              },
            }),
          }),
        },
        requestedWriter: writer,
      }),
    );
    await executeCanonicalInvocation(repo, registry);

    const context: ScheduledInvocationContext = {
      identityId,
      owner,
      schedulingKey: FIXTURE_E.schedulingKey,
      handlerKey: 'goal.reminder.fire',
      runAt: FIXTURE_E.runAt,
      payloadVersion: GOAL_REMINDER_PAYLOAD_VERSION,
      payload,
    };
    const opId = buildGoalReminderOperationId(context);
    const shared = await prisma.outboxMessage.findUniqueOrThrow({ where: { id: opId } });
    expect(shared.messageType).toBe('notification.requested');
    expect(shared.status).toBe('pending');

    const runtime = buildNotificationRuntime();
    await runtime.tick();

    const fact = await prisma.notification.findFirstOrThrow({
      where: { identityId, idempotencyKey: shared.idempotencyKey! },
    });
    expect(fact.workflowKey).toBe('goal.reminder');
    expect(fact.type).toBe(NotificationType.Reminder);
    expect(fact.category).toBe(NotificationCategory.Goal);
    expect(fact.relatedEntityType).toBe('Goal');
    expect(fact.relatedEntityId).toBe(goalId);
    expect(
      await prisma.notification.count({
        where: { identityId, idempotencyKey: shared.idempotencyKey! },
      }),
    ).toBe(1);
  });

  it('F: Routine projection persisted -> Scheduler wake -> routine.wallclock -> Notification Fact', async () => {
    await seedRoutineDefinition();
    const routineId = FIXTURE_F.routineId;
    const owner: SchedulingOwner = {
      identityId,
      type: ROUTINE_SCHEDULING_OWNER_TYPE,
      id: routineId,
    };
    const occurrenceKey = `routine:${routineId}:oc:${FIXTURE_F.firstOccurrenceAt}`;
    const intent = buildRoutineWallClockIntentFixture({
      identityId,
      routineId,
      occurrenceKey,
      scheduledFor: FIXTURE_F.firstOccurrenceAt,
    });

    const repo = await reconcileOwner(owner, [intent]);

    const owners = await repo.listOwnersByType(ROUTINE_SCHEDULING_OWNER_TYPE);
    expect(owners).toContainEqual(owner);

    const registry = new ScheduledHandlerRegistry();
    registry.register(
      createRoutineWallClockScheduledHandler({
        executionSource: createRoutineWallClockExecutionSource(
          createRoutinePrismaScheduleExecutionDeps(prisma),
        ),
      }),
    );
    const attempt = await executeCanonicalInvocation(repo, registry);
    expect(attempt.result).toMatchObject({ notificationRequested: true });

    // The durable occurrence fence committed AND the notification intent landed
    // in the same shared outbox the Notification runtime consumes.
    expect(await prisma.routineOccurrence.count()).toBe(1);
    const shared = await prisma.outboxMessage.findFirstOrThrow({
      where: { messageType: 'notification.requested' },
    });
    expect(shared.status).toBe('pending');
    expect(shared.idempotencyKey).toBe(
      buildIdempotencyKeyString({ identityId, source: 'routine', occurrenceKey }),
    );

    const runtime = buildNotificationRuntime();
    await runtime.tick();

    const fact = await prisma.notification.findFirstOrThrow({
      where: { identityId, idempotencyKey: shared.idempotencyKey! },
    });
    expect(fact.workflowKey).toBe('routine.intervention');
    expect(fact.type).toBe(NotificationType.Reminder);
    expect(fact.category).toBe(NotificationCategory.Reminder);
    // The routine envelope authors the related entity as the 'routine' source
    // type, distinct from the Task/Goal enum values.
    expect(fact.relatedEntityType).toBe('routine');
    expect(fact.relatedEntityId).toBe(routineId);
    expect(
      await prisma.notification.count({
        where: { identityId, idempotencyKey: shared.idempotencyKey! },
      }),
    ).toBe(1);
  });
  it('G: retires the Routine cloud lane so a Routine intent can never reach a handler or Fact', async () => {
    await seedRoutineDefinition();
    const owner: SchedulingOwner = {
      identityId,
      type: ROUTINE_SCHEDULING_OWNER_TYPE,
      id: FIXTURE_F.routineId,
    };
    const module = createScheduleOrchestrationModule({
      scheduler: {
        invocationRepository:
          createSchedulerPrismaRepositories(prisma).scheduledInvocationRepository,
      },
      taskProjection: {
        source: createTaskPrismaScheduleProjectionSource(prisma, TEST_USER_TIME_CONTEXT_PORT),
      },
      goalProjection: {
        source: createGoalPrismaScheduleProjectionSource(prisma, TEST_USER_TIME_CONTEXT_PORT),
      },
    });

    // Task and Goal keep their lanes; Routine registers no cloud handler.
    expect(module.handlerRegistry.has('routine.wallclock.fire')).toBe(false);
    expect(module.handlerRegistry.has('routine.elapsed.fire')).toBe(false);
    expect(module.handlerRegistry.keys()).toEqual([]);

    // The projection/repair lane no longer materializes a Routine invocation
    // for the seeded definition.
    await module.projectionRuntime.start();
    await module.projectionRuntime.stop();
    const routineOwners = await createSchedulerPrismaRepositories(
      prisma,
    ).scheduledInvocationRepository.listOwnersByType(ROUTINE_SCHEDULING_OWNER_TYPE);
    expect(routineOwners).toEqual([]);
    expect(
      await createSchedulerPrismaRepositories(prisma).scheduledInvocationRepository.findByOwner(
        owner,
      ),
    ).toEqual([]);
    expect(module.projectionRepairMetrics.snapshot().routine.repaired).toBe(0);
  });

  it('H: retires an in-flight Routine invocation at cutover without a fact or notification', async () => {
    await seedRoutineDefinition();
    const routineId = FIXTURE_F.routineId;
    const owner: SchedulingOwner = {
      identityId,
      type: ROUTINE_SCHEDULING_OWNER_TYPE,
      id: routineId,
    };
    const occurrenceKey = `routine:${routineId}:oc:${FIXTURE_F.firstOccurrenceAt}`;
    const intent = buildRoutineWallClockIntentFixture({
      identityId,
      routineId,
      occurrenceKey,
      scheduledFor: FIXTURE_F.firstOccurrenceAt,
    });
    const repo = await reconcileOwner(owner, [intent]);

    // A cloud worker claimed the Routine invocation just before the account
    // switched; its lease then expired while the generation lane was retired.
    const [pending] = await repo.findByOwner(owner);
    const claim = await repo.claimAndStart({
      invocationId: pending!.id,
      identityId,
      claimToken: 'cutover-claim',
      claimExpiresAt: Date.now() - 1,
      now: Date.now(),
      workerId: 'retired-cloud-worker',
    });
    expect(claim).not.toBeNull();
    expect(await repo.recoverExpiredClaims(Date.now())).toBeGreaterThan(0);

    const module = createScheduleOrchestrationModule({
      scheduler: {
        invocationRepository:
          createSchedulerPrismaRepositories(prisma).scheduledInvocationRepository,
      },
      taskProjection: {
        source: createTaskPrismaScheduleProjectionSource(prisma, TEST_USER_TIME_CONTEXT_PORT),
      },
      goalProjection: {
        source: createGoalPrismaScheduleProjectionSource(prisma, TEST_USER_TIME_CONTEXT_PORT),
      },
    });

    const attempt = await drainCanonicalInvocationToStatus(
      repo,
      module.handlerRegistry,
      'dead_letter',
    );
    expect(attempt.failureCode).toBe('UNKNOWN_HANDLER');
    expect(attempt.outcome).toBe('permanent_failure');

    // The retired lane produced neither business context nor a delivery intent.
    expect(await prisma.routineOccurrence.count()).toBe(0);
    expect(
      await prisma.outboxMessage.count({ where: { messageType: 'notification.requested' } }),
    ).toBe(0);
    expect(await prisma.notification.count({ where: { identityId } })).toBe(0);
  });

  it('I: retires a queued legacy Routine request without a cloud Fact', async () => {
    await seedRoutineDefinition();
    const routineId = FIXTURE_F.routineId;
    const occurrenceKey = `routine:${routineId}:oc:${FIXTURE_F.firstOccurrenceAt}`;
    const routineWriter = createRoutineOccurrenceNotificationWriter(writer);
    await routineWriter.enqueueRoutineOccurrenceRequested(
      buildRoutineOccurrenceNotificationRequest({
        identityId,
        routineId,
        occurrenceKey,
        scheduledFor: FIXTURE_F.firstOccurrenceAt,
        sourceRevision: FIXTURE_F.version,
        routineName: '晚间熄灯',
        routineDescription: '屋内灯光关闭，进入休息时间。',
      }),
    );
    const shared = await prisma.outboxMessage.findFirstOrThrow({
      where: { messageType: 'notification.requested' },
    });

    // The API host applies the retirement fence before any owner cutover fence;
    // a queued pre-retirement Routine request is consumed without a Fact.
    const runtime = buildNotificationRuntime({
      runRequestedMaterialization: (envelope, materialize) =>
        isRetiredRoutineReminderRequest(envelope) ? Promise.resolve() : materialize(),
    });
    await runtime.tick();
    await runtime.tick();

    expect(await prisma.notification.count({ where: { identityId } })).toBe(0);
    expect(await prisma.notificationDispatchOutbox.count({ where: { identityId } })).toBe(0);
    expect(await prisma.outboxMessage.findUnique({ where: { id: shared.id } })).toMatchObject({
      status: 'succeeded',
    });

    // The fence is Routine-only: a Task envelope still reaches its owner lane.
    expect(
      isRetiredRoutineReminderRequest({
        source: 'routine',
        workflowKey: 'task.reminder',
      } as NotificationRequested),
    ).toBe(false);
  });
});

function buildRoutineWallClockIntentFixture(input: {
  readonly routineId: string;
  readonly identityId: string;
  readonly occurrenceKey: string;
  readonly scheduledFor: number;
}): ScheduledIntent {
  return {
    schedulingKey: `routine.wallclock:${input.routineId}:${input.occurrenceKey}`,
    handlerKey: ROUTINE_WALLCLOCK_HANDLER_KEY,
    runAt: input.scheduledFor,
    payloadVersion: ROUTINE_WALLCLOCK_PAYLOAD_VERSION,
    payload: buildRoutineWallClockPayload({
      routineId: input.routineId,
      identityId: input.identityId,
      occurrenceKey: input.occurrenceKey,
      scheduledFor: input.scheduledFor,
      sourceRevision: FIXTURE_F.version,
    }),
    sourceRevision: FIXTURE_F.version,
  };
}
