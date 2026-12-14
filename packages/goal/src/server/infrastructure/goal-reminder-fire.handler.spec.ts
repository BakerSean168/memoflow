import { describe, expect, it, vi } from 'vitest';
import { GoalStatus, ReminderTriggerType } from '@memoflow/goal-contracts';
import { requireYmd } from '@memoflow/shared-primitives';
import {
  NotificationCategory,
  NotificationChannelType,
  NotificationType,
  type NotificationClientDTO,
} from '@memoflow/notification-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import type { BusinessOperationReceipt } from '@memoflow/reliable-messaging-contracts';
import {
  GOAL_REMINDER_NOTIFICATION_SOURCE,
  GOAL_REMINDER_WORKFLOW_KEY,
  buildGoalReminderOperationId,
  createGoalReminderFireHandler,
  executeGoalReminderFire,
  GoalReminderFirePayloadSchema,
  type GoalReminderFirePayload,
} from './goal-reminder-fire.handler';
import {
  GOAL_REMINDER_HANDLER_KEY,
  GOAL_REMINDER_PAYLOAD_VERSION,
} from './schedule-projection-source';
import { createGoalNotificationAttentionReader } from './goal-reminder-notification-attention.reader';

const IDENTITY_ID = 'IdentityId_goal-owner';
const GOAL_ID = 'GoalId_goal-1';
const SCHEDULING_KEY = 'GoalId_goal-1|2026-08-10T08:45:00.000Z';

const payload: GoalReminderFirePayload = {
  goalId: GOAL_ID,
  goalTitle: 'Ship R06',
  triggerType: ReminderTriggerType.RemainingDays,
  triggerValue: 3,
  start: { kind: 'day', date: requireYmd('2026-02-01') },
  target: { kind: 'quarter', year: 2026, quarter: 4 },
  reminderTime: 8 * 60,
};

const context = {
  identityId: IDENTITY_ID,
  owner: { identityId: IDENTITY_ID, type: 'Identity', id: IDENTITY_ID },
  schedulingKey: SCHEDULING_KEY,
  handlerKey: GOAL_REMINDER_HANDLER_KEY,
  runAt: new Date('2026-08-10T08:45:00.000Z').toISOString(),
  payloadVersion: GOAL_REMINDER_PAYLOAD_VERSION,
  payload,
};

function makeGoal(overrides: Record<string, unknown> = {}) {
  return {
    toServerDTO: () => ({
      id: GOAL_ID,
      identityId: IDENTITY_ID,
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
      ...overrides,
    }),
  };
}

function makeWriter(receipt: Partial<BusinessOperationReceipt> = {}) {
  const captured: Array<{ operationId: string; envelope: Record<string, unknown> }> = [];
  const enqueueNotificationRequested = vi.fn(
    async (input: { operationId: string; envelope: Record<string, unknown> }) => {
      captured.push(input);
      const idempotencyKey = input.envelope.idempotencyKey as string;
      return {
        schemaVersion: 1,
        operationId: input.operationId,
        identityId: IDENTITY_ID,
        source: GOAL_REMINDER_NOTIFICATION_SOURCE,
        occurrenceKey: SCHEDULING_KEY,
        idempotencyKey,
        status: 'pending',
        attempt: 0,
        lease: null,
        lastError: null,
        nextRetryAt: null,
        deadLetterAt: null,
        correlationId: idempotencyKey,
        causationId: null,
        attemptsHistory: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        finishedAt: null,
        ...receipt,
      } satisfies BusinessOperationReceipt;
    },
  );
  return {
    enqueueNotificationRequested,
    lastEnvelope: () => captured[0]?.envelope ?? null,
    lastInput: () => captured[0] ?? null,
  };
}

describe('GoalReminderFirePayloadSchema', () => {
  it('accepts a snapshot payload and rejects an unknown trigger type', () => {
    expect(GoalReminderFirePayloadSchema.parse(payload)).toEqual(payload);
    expect(() =>
      GoalReminderFirePayloadSchema.parse({ ...payload, triggerType: 'MysteryTrigger' }),
    ).toThrow();
  });

  it('decodes queued v2 startDate payloads into day-precision semantic starts', () => {
    const { start: _start, ...legacy } = payload;
    expect(
      GoalReminderFirePayloadSchema.parse({
        ...legacy,
        startDate: requireYmd('2026-02-01'),
      }),
    ).toEqual(payload);

    expect(
      GoalReminderFirePayloadSchema.parse({
        ...legacy,
        startDate: null,
      }).start,
    ).toBeNull();
  });
});

describe('createGoalReminderFireHandler', () => {
  it('requests InApp and Desktop when the desktop delivery channel is injected', async () => {
    const writer = makeWriter();
    const registration = createGoalReminderFireHandler({
      goalRepository: { findByIdForIdentity: vi.fn().mockResolvedValue(makeGoal()) },
      requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      deliveryChannel: NotificationChannelType.Desktop,
    });

    expect((await registration.handler.execute(context)).status).toBe('succeeded');
    expect(writer.lastEnvelope()?.suggestedChannels).toEqual([
      NotificationChannelType.InApp,
      NotificationChannelType.Desktop,
    ]);
  });

  it('normalizes queued legacy v2 payloads at the scheduler registration boundary', () => {
    const writer = makeWriter();
    const registration = createGoalReminderFireHandler({
      goalRepository: { findByIdForIdentity: vi.fn() },
      requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
    });
    const { start: _start, ...legacy } = payload;

    expect(
      registration.validatePayload({
        ...legacy,
        startDate: requireYmd('2026-02-01'),
      }),
    ).toEqual(payload);
  });
});

describe('buildGoalReminderOperationId', () => {
  it('is deterministic from the invocation schedulingKey', () => {
    expect(buildGoalReminderOperationId(context)).toBe(`goal-reminder:${SCHEDULING_KEY}`);
  });
});

describe('executeGoalReminderFire', () => {
  it('emits ONE idempotent NotificationRequested envelope for an eligible in-progress goal', async () => {
    const findByIdForIdentity = vi.fn().mockResolvedValue(makeGoal());
    const writer = makeWriter();
    const result = await executeGoalReminderFire(
      {
        goalRepository: { findByIdForIdentity },
        requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      },
      context,
    );

    expect(findByIdForIdentity).toHaveBeenCalledWith(IDENTITY_ID, GOAL_ID, {
      includeChildren: true,
    });
    expect(writer.enqueueNotificationRequested).toHaveBeenCalledTimes(1);

    const envelope = writer.lastEnvelope()!;
    const expectedIdempotencyKey = buildIdempotencyKeyString({
      identityId: IDENTITY_ID,
      source: GOAL_REMINDER_NOTIFICATION_SOURCE,
      occurrenceKey: SCHEDULING_KEY,
    });
    expect(envelope).toMatchObject({
      identityId: IDENTITY_ID,
      source: GOAL_REMINDER_NOTIFICATION_SOURCE,
      occurrenceKey: SCHEDULING_KEY,
      idempotencyKey: expectedIdempotencyKey,
      workflowKey: GOAL_REMINDER_WORKFLOW_KEY,
      topic: GOAL_REMINDER_WORKFLOW_KEY,
      relatedEntity: { type: 'Goal', id: GOAL_ID },
      content: {
        type: NotificationType.Reminder,
        category: NotificationCategory.Goal,
        title: '目标提醒：Ship R06',
        content: '目标「Ship R06」距离目标周期结束还有 3 天。',
      },
      suggestedChannels: [NotificationChannelType.InApp, NotificationChannelType.Push],
      correlationId: SCHEDULING_KEY,
    });

    expect(writer.enqueueNotificationRequested).toHaveBeenCalledWith({
      operationId: `goal-reminder:${SCHEDULING_KEY}`,
      envelope,
    });
    expect(result).toEqual({
      status: 'succeeded',
      result: {
        goalId: GOAL_ID,
        goalTitle: 'Ship R06',
        triggerType: ReminderTriggerType.RemainingDays,
        triggerValue: 3,
        operationId: `goal-reminder:${SCHEDULING_KEY}`,
        idempotencyKey: expectedIdempotencyKey,
      },
    });
  });

  it('fires an absolute reminder for a planned Goal', async () => {
    const remindAt = Date.parse('2026-09-30T09:30:00.000Z');
    const absolutePayload: GoalReminderFirePayload = {
      ...payload,
      triggerType: ReminderTriggerType.AbsoluteAt,
      triggerValue: remindAt,
      start: null,
      target: null,
      reminderTime: remindAt,
    };
    const findByIdForIdentity = vi.fn().mockResolvedValue(
      makeGoal({
        status: GoalStatus.Planned,
        summary: 'Review the release goal.',
        reminderConfig: {
          enabled: true,
          triggers: [{ type: ReminderTriggerType.AbsoluteAt, value: remindAt, enabled: true }],
        },
      }),
    );
    const writer = makeWriter();

    const result = await executeGoalReminderFire(
      {
        goalRepository: { findByIdForIdentity },
        requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      },
      { ...context, payload: absolutePayload },
    );

    expect(result.status).toBe('succeeded');
    expect((writer.lastEnvelope()?.content as { content: string }).content).toBe(
      'Review the release goal.',
    );
  });

  it('uses target-date wording for a day-precision target', async () => {
    const findByIdForIdentity = vi.fn().mockResolvedValue(makeGoal());
    const writer = makeWriter();

    await executeGoalReminderFire(
      {
        goalRepository: { findByIdForIdentity },
        requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      },
      {
        ...context,
        payload: {
          ...payload,
          target: { kind: 'day', date: requireYmd('2026-09-01') },
        },
      },
    );

    const envelope = writer.lastEnvelope()!;
    expect((envelope.content as { content: string }).content).toBe(
      '目标「Ship R06」距离目标日期还有 3 天。',
    );
  });

  it('uses the TimeProgressPercentage content for that trigger type', async () => {
    const findByIdForIdentity = vi.fn().mockResolvedValue(
      makeGoal({
        status: GoalStatus.InProgress,
        reminderConfig: {
          enabled: true,
          triggers: [
            { type: ReminderTriggerType.TimeProgressPercentage, value: 30, enabled: true },
          ],
        },
      }),
    );
    const writer = makeWriter();
    const result = await executeGoalReminderFire(
      {
        goalRepository: { findByIdForIdentity },
        requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      },
      {
        ...context,
        payload: {
          ...payload,
          triggerType: ReminderTriggerType.TimeProgressPercentage,
          triggerValue: 30,
        },
      },
    );
    const envelope = writer.lastEnvelope()!;
    expect((envelope.content as { content: string }).content).toBe(
      '目标「Ship R06」已达到 30% 时间进度节点。',
    );
    expect(result.status).toBe('succeeded');
  });

  it.each([
    ['GOAL_NOT_FOUND', null],
    ['GOAL_COMPLETED', { status: GoalStatus.Completed, completedAt: Date.UTC(2026, 5, 1) }],
    ['GOAL_ABANDONED', { status: GoalStatus.Abandoned }],
    ['GOAL_ARCHIVED', { archivedAt: Date.UTC(2026, 3, 1) }],
    ['GOAL_DELETED', { deletedAt: Date.UTC(2026, 3, 1) }],
    ['GOAL_NOT_IN_PROGRESS', { status: 'Draft' }],
    ['GOAL_REMINDER_DISABLED', { reminderConfig: { enabled: false } }],
    [
      'GOAL_TRIGGER_DISABLED',
      {
        reminderConfig: {
          enabled: true,
          triggers: [{ type: ReminderTriggerType.RemainingDays, value: 3, enabled: false }],
        },
      },
    ],
    [
      'GOAL_TRIGGER_DISABLED',
      {
        reminderConfig: {
          enabled: true,
          triggers: [{ type: ReminderTriggerType.RemainingDays, value: 5, enabled: true }],
        },
      },
    ],
  ])('returns skipped %s and writes nothing', async (expectedCode, goalOverride) => {
    const findByIdForIdentity = vi
      .fn()
      .mockResolvedValue(
        goalOverride === null ? null : makeGoal(goalOverride as Record<string, unknown>),
      );
    const writer = makeWriter();
    const result = await executeGoalReminderFire(
      {
        goalRepository: { findByIdForIdentity },
        requestedWriter: { enqueueNotificationRequested: writer.enqueueNotificationRequested },
      },
      context,
    );

    expect(result).toMatchObject({
      status: 'skipped',
      result: {
        goalId: GOAL_ID,
        skippedReason: expectedCode,
      },
    });
    expect(writer.enqueueNotificationRequested).not.toHaveBeenCalled();
  });
});

describe('createGoalNotificationAttentionReader', () => {
  function notification(
    id: string,
    relatedEntityType: string | null,
    relatedEntityId: string | null,
  ): NotificationClientDTO {
    return { id, relatedEntityType, relatedEntityId } as unknown as NotificationClientDTO;
  }

  it('marks a reminder whose goal was soft-deleted as sourceMissing', async () => {
    const reader = createGoalNotificationAttentionReader({
      goalRepository: {
        findByIdForIdentity: vi.fn().mockResolvedValue({ id: GOAL_ID, deletedAt: 42 }),
      },
    });

    const states = await reader({
      identityId: IDENTITY_ID,
      notifications: [notification('n1', 'Goal', GOAL_ID)],
      now: 1_000,
    });

    expect(states.get('n1')).toEqual({
      groupKey: GOAL_ID,
      sourceMissing: true,
      needsAction: false,
      nextAttentionAt: null,
    });
  });

  it('marks a reminder whose goal was permanently deleted as sourceMissing', async () => {
    const reader = createGoalNotificationAttentionReader({
      goalRepository: {
        findByIdForIdentity: vi.fn().mockResolvedValue(null),
      },
    });

    const states = await reader({
      identityId: IDENTITY_ID,
      notifications: [notification('n1', 'Goal', GOAL_ID)],
      now: 1_000,
    });

    expect(states.get('n1')?.sourceMissing).toBe(true);
  });

  it('leaves a reminder for a live goal to normal unread projection', async () => {
    const findByIdForIdentity = vi.fn().mockResolvedValue({ id: GOAL_ID, deletedAt: null });
    const reader = createGoalNotificationAttentionReader({
      goalRepository: { findByIdForIdentity },
    });

    const states = await reader({
      identityId: IDENTITY_ID,
      notifications: [
        notification('n1', 'Goal', GOAL_ID),
        notification('n2', 'Task', 'occurrence-1'),
      ],
      now: 1_000,
    });

    expect(states.size).toBe(0);
    expect(findByIdForIdentity).toHaveBeenCalledOnce();
    expect(findByIdForIdentity).toHaveBeenCalledWith(IDENTITY_ID, GOAL_ID);
  });
});
