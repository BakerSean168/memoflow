import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import type { INotificationRepository } from '../../domain/repositories';
import { NotificationMaintenanceApplicationService } from './notification-maintenance-application-service';
import { NotificationCategory } from '@memoflow/notification-contracts';

const IDENTITY_ID = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';

function createNotificationRecord(
  overrides: Partial<{
    id: string;
    identityId: string;
    category: NotificationCategory;
    expiresAt: number | null;
    isRead: boolean;
    updatedAt: number;
  }> = {},
) {
  const dto = {
    id: 'INotificationId_550e8400-e29b-41d4-a716-446655440000',
    identityId: IDENTITY_ID,
    workflowKey: 'system.general',
    topic: 'system.general',
    idempotencyKey: 'maintenance-fixture',
    title: 'Notification',
    content: 'Content',
    type: 'Info',
    category: NotificationCategory.System,
    importance: 'Moderate',
    urgency: 'Medium',
    isRead: false,
    readAt: null,
    actions: null,
    metadata: null,
    expiresAt: null,
    version: 1,
    createdAt: 100,
    updatedAt: 100,
    deletedAt: null,
    notificationChannels: null,
    ...overrides,
  };

  return {
    id: dto.id,
    markAsUnread: vi.fn(),
    softDelete: vi.fn(),
    toServerDTO: vi.fn().mockReturnValue(dto),
  };
}

describe('NotificationMaintenanceApplicationService', () => {
  let notificationRepository: ReturnType<typeof createMockRepo<INotificationRepository>>;
  let service: NotificationMaintenanceApplicationService;

  beforeEach(() => {
    notificationRepository = createMockRepo<INotificationRepository>({
      findByIdForIdentity: vi.fn().mockResolvedValue(null),
      findByIdentityId: vi.fn().mockResolvedValue([]),
      save: vi.fn().mockResolvedValue(undefined),
      saveMany: vi.fn().mockResolvedValue(undefined),
      softDeleteReadIfUnchanged: vi.fn().mockResolvedValue(true),
    });
    service = new NotificationMaintenanceApplicationService(notificationRepository);
  });

  it.each([['markAsUnread', 'markAsUnread']] as const)(
    '%s mutates and saves the identity-owned notification',
    async (method, mutation) => {
      const notification = createNotificationRecord();
      (notificationRepository.findByIdForIdentity as ReturnType<typeof vi.fn>).mockResolvedValue(
        notification,
      );

      const result = await service[method](notification.id, IDENTITY_ID);

      expect(notification[mutation]).toHaveBeenCalledTimes(1);
      expect(notificationRepository.save).toHaveBeenCalledWith(notification);
      expect(result.ok).toBe(true);
    },
  );

  it.each(['markAsUnread'] as const)(
    '%s fails closed when the notification is not identity-owned',
    async (method) => {
      const result = await service[method]('missing', IDENTITY_ID);

      expect(result).toEqual({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'notification not found' },
      });
      expect(notificationRepository.save).not.toHaveBeenCalled();
    },
  );

  it('rechecks cleanup candidates and counts only conditional tombstones that actually commit', async () => {
    const eligible = createNotificationRecord({ id: 'eligible', isRead: true });
    const raced = createNotificationRecord({ id: 'raced', isRead: true });
    const unread = createNotificationRecord({ id: 'unread', isRead: false });
    const changed = createNotificationRecord({ id: 'changed', isRead: true, updatedAt: 200 });
    const unknown = createNotificationRecord({ id: 'unknown', isRead: true });
    const candidates = new Map(
      [eligible, raced, unread, changed].map((record) => [
        record.id,
        { ...record.toServerDTO(), updatedAt: 100, isRead: true },
      ]),
    );
    vi.mocked(notificationRepository.findByIdentityId).mockResolvedValue([
      eligible,
      raced,
      unread,
      changed,
      unknown,
    ] as never);
    vi.mocked(notificationRepository.softDeleteReadIfUnchanged)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    expect(await service.cleanupResolvedNotifications(IDENTITY_ID, candidates)).toEqual({
      ok: true,
      data: { deletedCount: 1 },
    });
    expect(notificationRepository.softDeleteReadIfUnchanged).toHaveBeenCalledTimes(2);
    expect(unread.softDelete).not.toHaveBeenCalled();
    expect(changed.softDelete).not.toHaveBeenCalled();
    expect(unknown.softDelete).not.toHaveBeenCalled();
  });
});
