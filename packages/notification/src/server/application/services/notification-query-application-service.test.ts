import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import type {
  INotificationInteractionRepository,
  INotificationRepository,
} from '../../domain/repositories';
import { Notification } from '../../domain/aggregates/notification';
import { NotificationMaintenanceApplicationService } from './notification-maintenance-application-service';
import { ExecuteNotificationActionUseCase } from '../use-cases/commands/execute-notification-action.use-case';
import { NotificationQueryApplicationService } from './notification-query-application-service';
import {
  NotificationCategory,
  NotificationType,
  type NotificationClientDTO,
} from '@memoflow/notification-contracts';

const IDENTITY_ID = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';

type NotificationDtoOverrides = Partial<{
  id: string;
  identityId: string;
  title: string;
  content: string;
  type: NotificationType;
  category: NotificationCategory;
  workflowKey: string;
  topic: string;
  isRead: boolean;
  importance: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  archivedAt: number | null;
  actions: NotificationClientDTO['actions'];
  expiresAt: number | null;
  relatedEntityType: string;
  relatedEntityId: string;
}>;

function createNotificationRecord(overrides: NotificationDtoOverrides = {}) {
  const dto = {
    id: 'INotificationId_550e8400-e29b-41d4-a716-446655440000',
    identityId: IDENTITY_ID,
    workflowKey: 'system.general',
    topic: 'system.general',
    idempotencyKey: 'query-test-1',
    title: 'System update',
    content: 'A system event happened',
    type: NotificationType.Info,
    category: NotificationCategory.System,
    importance: 'Moderate',
    urgency: 'Medium',
    relatedEntityType: null,
    relatedEntityId: null,
    navigationIntent: null,
    correlationId: null,
    causationId: null,
    isRead: false,
    readAt: null,
    actions: null,
    metadata: null,
    expiresAt: null,
    version: 1,
    createdAt: 100,
    updatedAt: 110,
    deletedAt: null,
    archivedAt: null,
    notificationChannels: null,
    ...overrides,
  };

  return {
    toServerDTO: vi.fn().mockReturnValue(dto),
  };
}

describe('NotificationQueryApplicationService', () => {
  let notificationRepository: ReturnType<typeof createMockRepo<INotificationRepository>>;
  let interactionRepository: ReturnType<typeof createMockRepo<INotificationInteractionRepository>>;
  let service: NotificationQueryApplicationService;

  it('withdraws legacy unread orphan reminders and lets cleanup delete them', async () => {
    const record = Notification.create({
      identityId: IDENTITY_ID as never,
      workflowKey: 'routine.intervention',
      topic: 'routine',
      idempotencyKey: 'orphan',
      title: 'Legacy reminder',
      content: 'Deleted routine',
      type: NotificationType.Reminder,
      category: NotificationCategory.Reminder,
      actions: [
        {
          kind: 'owner-command',
          actionKey: 'complete',
          labelKey: 'routine.action.complete',
          owner: { type: 'routine-occurrence', id: 'occ-1' },
          commandKey: 'routine.complete',
          input: { routineId: 'deleted', occurrenceKey: 'occ-1' },
        },
      ],
    });
    const repository = createMockRepo<INotificationRepository>({
      findByIdentityId: vi.fn().mockResolvedValue([record]),
      findByIdForIdentity: vi.fn().mockResolvedValue(record),
      save: vi.fn(),
      softDeleteReadIfUnchanged: vi.fn().mockResolvedValue(true),
    });
    const interactions = createMockRepo<INotificationInteractionRepository>({
      listByNotifications: vi.fn().mockResolvedValue([]),
    });
    const owners = {
      readAttention: vi.fn().mockResolvedValue(
        new Map([
          [
            String(record.id),
            {
              groupKey: 'deleted',
              sourceMissing: true,
              needsAction: false,
              nextAttentionAt: null,
            },
          ],
        ]),
      ),
    };
    const query = new NotificationQueryApplicationService(
      repository,
      interactions,
      owners,
      () => 1000,
    );
    expect(record.isRead).toBe(false);
    const candidates = await query.getCleanupCandidates(IDENTITY_ID);
    expect(record.isRead).toBe(true);
    expect(record.expiresAt).toBe(1000);
    const page = await query.listNotifications({ identityId: IDENTITY_ID });
    expect(page.ok && page.data.notifications[0]).toMatchObject({
      needsAttention: false,
      actions: [],
    });
    const execute = vi.fn();
    const action = new ExecuteNotificationActionUseCase(
      repository,
      interactions,
      { execute },
      () => new Date(1001),
    );
    expect(
      (
        await action.execute({
          identityId: IDENTITY_ID,
          notificationId: String(record.id),
          actionKey: 'complete',
        })
      ).ok,
    ).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(
      await new NotificationMaintenanceApplicationService(repository).cleanupResolvedNotifications(
        IDENTITY_ID,
        candidates,
      ),
    ).toEqual({ ok: true, data: { deletedCount: 1 } });
  });

  it('uses the stored revision when persistence refreshes the withdrawal timestamp', async () => {
    const source = createNotificationRecord();
    const id = source.toServerDTO().id;
    const record = { ...source, id, withdraw: vi.fn() };
    const saved = createNotificationRecord({ isRead: true, expiresAt: 1000, updatedAt: 200 });
    const repository = createMockRepo<INotificationRepository>({
      findByIdentityId: vi.fn().mockResolvedValue([record]),
      findByIdForIdentity: vi.fn().mockResolvedValue(saved),
      save: vi.fn(),
    });
    const interactions = createMockRepo<INotificationInteractionRepository>({
      listByNotifications: vi.fn().mockResolvedValue([]),
    });
    const owners = {
      readAttention: vi.fn().mockResolvedValue(
        new Map([
          [
            id,
            {
              groupKey: 'deleted',
              sourceMissing: true,
              needsAction: false,
              nextAttentionAt: null,
            },
          ],
        ]),
      ),
    };
    const query = new NotificationQueryApplicationService(
      repository,
      interactions,
      owners,
      () => 1000,
    );
    expect((await query.getCleanupCandidates(IDENTITY_ID)).get(id)).toMatchObject({
      isRead: true,
      updatedAt: 200,
    });
    expect(record.withdraw).toHaveBeenCalledOnce();
  });

  it('withdraws only the deleted owner reminder and leaves unrelated sources pending', async () => {
    const taskRecord = Notification.create({
      identityId: IDENTITY_ID as never,
      workflowKey: 'task.reminder',
      topic: 'task.reminder',
      idempotencyKey: 'task-orphan',
      title: 'Task reminder',
      content: 'Deleted task',
      type: NotificationType.Reminder,
      category: NotificationCategory.Task,
      relatedEntityType: 'Task',
      relatedEntityId: 'TaskOccurrenceId_deleted',
    });
    const goalRecord = Notification.create({
      identityId: IDENTITY_ID as never,
      workflowKey: 'goal.reminder',
      topic: 'goal.reminder',
      idempotencyKey: 'goal-live',
      title: 'Goal reminder',
      content: 'Live goal',
      type: NotificationType.Reminder,
      category: NotificationCategory.Goal,
      relatedEntityType: 'Goal',
      relatedEntityId: 'GoalId_live',
    });
    const repository = createMockRepo<INotificationRepository>({
      findByIdentityId: vi.fn().mockResolvedValue([taskRecord, goalRecord]),
      findByIdForIdentity: vi
        .fn()
        .mockImplementation(async (_identityId, id) =>
          String(id) === String(taskRecord.id) ? taskRecord : goalRecord,
        ),
      save: vi.fn(),
    });
    const interactions = createMockRepo<INotificationInteractionRepository>({
      listByNotifications: vi.fn().mockResolvedValue([]),
    });
    const owners = {
      readAttention: vi.fn().mockResolvedValue(
        new Map([
          [
            String(taskRecord.id),
            {
              groupKey: 'TaskOccurrenceId_deleted',
              sourceMissing: true,
              needsAction: false,
              nextAttentionAt: null,
            },
          ],
        ]),
      ),
    };
    const query = new NotificationQueryApplicationService(
      repository,
      interactions,
      owners,
      () => 1000,
    );

    const candidates = await query.getCleanupCandidates(IDENTITY_ID);

    expect(taskRecord.isRead).toBe(true);
    expect(taskRecord.expiresAt).toBe(1000);
    expect(goalRecord.isRead).toBe(false);
    expect(goalRecord.expiresAt).toBeNull();
    expect(candidates.has(String(taskRecord.id))).toBe(true);
    expect(candidates.has(String(goalRecord.id))).toBe(false);
  });

  beforeEach(() => {
    notificationRepository = createMockRepo<INotificationRepository>({
      findByIdentityId: vi.fn().mockResolvedValue([]),
      findByRelatedEntity: vi.fn().mockResolvedValue([]),
      findByIdForIdentity: vi.fn().mockResolvedValue(null),
    });
    interactionRepository = createMockRepo<INotificationInteractionRepository>({
      listByNotification: vi.fn().mockResolvedValue([]),
      listByNotifications: vi.fn().mockResolvedValue([]),
    });
    service = new NotificationQueryApplicationService(
      notificationRepository,
      interactionRepository,
    );
  });

  it('filters, sorts, and paginates notifications in the application layer', async () => {
    (notificationRepository.findByIdentityId as ReturnType<typeof vi.fn>).mockResolvedValue([
      createNotificationRecord({
        id: 'INotificationId_550e8400-e29b-41d4-a716-446655440001',
        title: 'Alpha task',
        content: 'Focus session',
        category: NotificationCategory.Task,
        type: NotificationType.Info,
        isRead: false,
        createdAt: 100,
        updatedAt: 200,
      }),
      createNotificationRecord({
        id: 'INotificationId_550e8400-e29b-41d4-a716-446655440002',
        title: 'Beta task',
        content: 'Focus longer',
        category: NotificationCategory.Task,
        type: NotificationType.Info,
        isRead: false,
        createdAt: 150,
        updatedAt: 250,
      }),
      createNotificationRecord({
        id: 'INotificationId_550e8400-e29b-41d4-a716-446655440003',
        title: 'Gamma read',
        content: 'Already read',
        category: NotificationCategory.Task,
        type: NotificationType.Info,
        isRead: true,
        createdAt: 175,
        updatedAt: 300,
      }),
    ]);

    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
      category: NotificationCategory.Task,
      isRead: false,
      keyword: 'task',
      page: 1,
      limit: 1,
      sortBy: 'updatedAt',
      sortOrder: 'desc',
    });

    expect(notificationRepository.findByIdentityId).toHaveBeenCalledWith(IDENTITY_ID, {
      includeDeleted: true,
      includeRead: true,
      archiveState: 'all',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({
        notifications: [
          expect.objectContaining({
            id: 'INotificationId_550e8400-e29b-41d4-a716-446655440002',
            title: 'Beta task',
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 1,
        hasMore: true,
        nextAttentionAt: null,
        cleanupEligibleCount: expect.any(Number),
      });
    }
  });

  it('filters related entities after projecting the identity', async () => {
    (notificationRepository.findByIdentityId as ReturnType<typeof vi.fn>).mockResolvedValue([
      createNotificationRecord({
        id: 'INotificationId_550e8400-e29b-41d4-a716-446655440010',
        relatedEntityType: 'Task',
        relatedEntityId: 'TaskId_550e8400-e29b-41d4-a716-446655440001',
      }),
    ]);

    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
      relatedEntityType: 'Task',
      relatedEntityId: 'TaskId_550e8400-e29b-41d4-a716-446655440001',
    });

    expect(notificationRepository.findByIdentityId).toHaveBeenCalledWith(IDENTITY_ID, {
      includeDeleted: true,
      includeRead: true,
      archiveState: 'all',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.total).toBe(1);
    }
  });

  it('suppresses stale owner commands after an accepted business interaction without changing read state', async () => {
    const notificationId = 'INotificationId_550e8400-e29b-41d4-a716-446655440020';
    (notificationRepository.findByIdentityId as ReturnType<typeof vi.fn>).mockResolvedValue([
      createNotificationRecord({
        id: notificationId,
        isRead: false,
        actions: [
          {
            kind: 'owner-command',
            actionKey: 'complete',
            labelKey: 'routine.action.complete',
            owner: { type: 'routine-occurrence', id: 'occ-1' },
            commandKey: 'routine.complete',
            input: { routineId: 'routine-1', occurrenceKey: 'occ-1' },
          },
          {
            kind: 'owner-command',
            actionKey: 'snooze-10m',
            labelKey: 'routine.action.snooze10m',
            owner: { type: 'routine-occurrence', id: 'occ-1' },
            commandKey: 'routine.snooze',
            input: {
              routineId: 'routine-1',
              occurrenceKey: 'occ-1',
              durationMs: 600_000,
            },
          },
          {
            kind: 'archive',
            actionKey: 'archive',
            labelKey: 'notification.action.archive',
          },
        ],
      }),
    ]);
    (interactionRepository.listByNotifications as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 'interaction-1',
        idempotencyKey: 'notification:n:action:complete',
        identityId: IDENTITY_ID,
        notificationId,
        actionKey: 'complete',
        actionKind: 'owner-command',
        occurredAt: 500,
        commandReceiptId: 'routine-interaction-1',
        outcome: 'accepted',
        correlationId: null,
        causationId: null,
      },
    ]);

    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
      page: 1,
      limit: 20,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.notifications[0]).toMatchObject({
      id: notificationId,
      isRead: false,
      actions: [],
    });
    expect(interactionRepository.listByNotifications).toHaveBeenCalledWith(IDENTITY_ID, [
      notificationId,
    ]);
  });

  it('keeps owner commands available when the interaction was rejected', async () => {
    const notificationId = 'INotificationId_550e8400-e29b-41d4-a716-446655440021';
    (notificationRepository.findByIdentityId as ReturnType<typeof vi.fn>).mockResolvedValue([
      createNotificationRecord({
        id: notificationId,
        actions: [
          {
            kind: 'owner-command',
            actionKey: 'complete',
            labelKey: 'routine.action.complete',
            owner: { type: 'routine-occurrence', id: 'occ-1' },
            commandKey: 'routine.complete',
            input: { routineId: 'routine-1', occurrenceKey: 'occ-1' },
          },
        ],
      }),
    ]);
    (interactionRepository.listByNotifications as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 'interaction-rejected',
        idempotencyKey: 'notification:n:action:complete',
        identityId: IDENTITY_ID,
        notificationId,
        actionKey: 'complete',
        actionKind: 'owner-command',
        occurredAt: 500,
        commandReceiptId: null,
        outcome: 'rejected',
        correlationId: null,
        causationId: null,
      },
    ]);

    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.notifications[0]?.actions).toEqual([
      expect.objectContaining({ actionKey: 'complete' }),
    ]);
  });

  it('returns NOT_FOUND for missing notification detail', async () => {
    const result = await service.getNotification('missing', IDENTITY_ID);

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'notification not found',
      },
    });
  });
  it('counts all pending facts before pagination and preserves read-but-open routines after read-all', async () => {
    const records = Array.from({ length: 25 }, (_, index) =>
      createNotificationRecord({ id: 'ordinary-' + index, createdAt: index }),
    );
    const routine = createNotificationRecord({
      id: 'routine',
      workflowKey: 'routine.intervention',
      isRead: true,
      createdAt: 100,
    });
    records.push(
      routine,
      createNotificationRecord({ id: 'read', isRead: true }),
      createNotificationRecord({ id: 'foreign', identityId: 'other' }),
    );
    vi.mocked(notificationRepository.findByIdentityId).mockResolvedValue(records as never);
    const readAttention = vi.fn(
      async () =>
        new Map([
          ['routine', { groupKey: 'routine/occurrence', needsAction: true, nextAttentionAt: null }],
        ]),
    );
    service = new NotificationQueryApplicationService(
      notificationRepository,
      interactionRepository,
      { readAttention },
      () => 1_000,
    );
    const page = await service.listNotifications({
      identityId: IDENTITY_ID,
      needsAttention: true,
      limit: 20,
    });
    expect(page.ok && page.data.total).toBe(26);
    expect(page.ok && page.data.notifications).toHaveLength(20);
    expect(await service.getAttentionCount(IDENTITY_ID)).toEqual({
      ok: true,
      data: { count: 26, nextAttentionAt: null },
    });
    for (const record of records)
      record.toServerDTO.mockReturnValue({ ...record.toServerDTO(), isRead: true });
    expect(await service.getAttentionCount(IDENTITY_ID)).toEqual({
      ok: true,
      data: { count: 1, nextAttentionAt: null },
    });
    const read = await service.listNotifications({ identityId: IDENTITY_ID, needsAttention: true });
    expect(read.ok && read.data.notifications.map((notification) => notification.id)).toEqual([
      'routine',
    ]);
  });

  it('restores snoozed attention at the deadline and supersedes old presentations even through history filters', async () => {
    const complete = {
      kind: 'owner-command',
      actionKey: 'complete',
      labelKey: 'complete',
      owner: { type: 'routine-occurrence', id: 'occ-1' },
      commandKey: 'routine.complete',
    } as const;
    const snooze = { ...complete, actionKey: 'snooze-10m', commandKey: 'routine.snooze' } as const;
    const records = [
      createNotificationRecord({
        id: 'old',
        title: 'Old presentation',
        workflowKey: 'routine.intervention',
        isRead: true,
        createdAt: 100,
        actions: [complete, snooze],
      }),
    ];
    vi.mocked(notificationRepository.findByIdentityId).mockResolvedValue(records as never);
    vi.mocked(interactionRepository.listByNotifications).mockResolvedValue([
      {
        identityId: IDENTITY_ID,
        notificationId: 'old',
        actionKey: 'snooze-10m',
        actionKind: 'owner-command',
        outcome: 'accepted',
      },
    ] as never);
    let now = 1_000;
    const readAttention = vi.fn(
      async (_identity: string, notifications: readonly NotificationClientDTO[]) =>
        new Map(
          notifications.map((notification) => [
            String(notification.id),
            {
              groupKey: 'routine/occurrence',
              needsAction: now >= 2_000,
              nextAttentionAt: now < 2_000 ? 2_000 : null,
            },
          ]),
        ),
    );
    service = new NotificationQueryApplicationService(
      notificationRepository,
      interactionRepository,
      { readAttention },
      () => now,
    );
    expect(await service.getAttentionCount(IDENTITY_ID)).toEqual({
      ok: true,
      data: { count: 0, nextAttentionAt: 2_000 },
    });
    now = 2_000;
    const due = await service.listNotifications({ identityId: IDENTITY_ID, needsAttention: true });
    expect(due.ok && due.data.notifications[0]).toMatchObject({
      id: 'old',
      isRead: true,
      needsAttention: true,
      actions: [complete],
    });
    records.push(
      createNotificationRecord({
        id: 'new',
        workflowKey: 'routine.intervention',
        createdAt: 2_000,
        actions: [complete, snooze],
      }),
    );
    expect(await service.getAttentionCount(IDENTITY_ID)).toEqual({
      ok: true,
      data: { count: 1, nextAttentionAt: null },
    });
    const latest = await service.listNotifications({
      identityId: IDENTITY_ID,
      needsAttention: true,
    });
    expect(latest.ok && latest.data.notifications[0]).toMatchObject({
      id: 'new',
      actions: [complete, snooze],
    });
    const oldSearch = await service.listNotifications({
      identityId: IDENTITY_ID,
      keyword: 'Old',
      isRead: true,
    });
    expect(oldSearch.ok && oldSearch.data.notifications[0]).toMatchObject({
      needsAttention: false,
      actions: [],
    });
  });

  it('only offers cleanup for read resolved facts; protects pending, deferred, unread and unknown owners', async () => {
    const action = {
      kind: 'owner-command',
      actionKey: 'complete',
      labelKey: 'complete',
      owner: { type: 'routine-occurrence', id: 'occ-1' },
      commandKey: 'routine.complete',
    } as const;
    const records = [
      createNotificationRecord({ id: 'read-info', isRead: true }),
      createNotificationRecord({ id: 'unread-info' }),
      createNotificationRecord({ id: 'done', isRead: true, actions: [action] }),
      createNotificationRecord({ id: 'pending', isRead: true, actions: [action] }),
      createNotificationRecord({ id: 'deferred', isRead: true, actions: [action] }),
      createNotificationRecord({ id: 'unknown', isRead: true, actions: [action] }),
      createNotificationRecord({ id: 'deleted', isRead: true, deletedAt: 500 }),
    ];
    vi.mocked(notificationRepository.findByIdentityId).mockResolvedValue(records as never);
    service = new NotificationQueryApplicationService(
      notificationRepository,
      interactionRepository,
      {
        readAttention: vi.fn(
          async () =>
            new Map([
              ['done', { groupKey: 'done', needsAction: false, nextAttentionAt: null }],
              ['pending', { groupKey: 'pending', needsAction: true, nextAttentionAt: null }],
              ['deferred', { groupKey: 'deferred', needsAction: false, nextAttentionAt: 2000 }],
            ]),
        ),
      },
      () => 1000,
    );
    expect([...(await service.getCleanupCandidates(IDENTITY_ID)).keys()].sort()).toEqual([
      'done',
      'read-info',
    ]);
    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
      needsAttention: true,
      limit: 1,
    });
    expect(result.ok && result.data.cleanupEligibleCount).toBe(2);
  });

  it('keeps count/list visibility consistent for resolved, archived, deleted and expired facts', async () => {
    const records = [
      createNotificationRecord({ id: 'old', createdAt: 100 }),
      createNotificationRecord({ id: 'deleted-new', createdAt: 200, deletedAt: 500 }),
      createNotificationRecord({ id: 'archived', archivedAt: 500 }),
      createNotificationRecord({ id: 'expired', expiresAt: 900 }),
      createNotificationRecord({ id: 'done', isRead: false }),
    ];
    vi.mocked(notificationRepository.findByIdentityId).mockResolvedValue(records as never);
    const readAttention = vi.fn(
      async () =>
        new Map([
          ['old', { groupKey: 'same', needsAction: true, nextAttentionAt: null }],
          ['deleted-new', { groupKey: 'same', needsAction: true, nextAttentionAt: null }],
          ['done', { groupKey: 'done', needsAction: false, nextAttentionAt: null }],
        ]),
    );
    service = new NotificationQueryApplicationService(
      notificationRepository,
      interactionRepository,
      { readAttention },
      () => 1_000,
    );
    expect(await service.getAttentionCount(IDENTITY_ID)).toEqual({
      ok: true,
      data: { count: 0, nextAttentionAt: null },
    });
    const result = await service.listNotifications({
      identityId: IDENTITY_ID,
      needsAttention: true,
    });
    expect(result.ok && result.data.total).toBe(0);
  });
});
