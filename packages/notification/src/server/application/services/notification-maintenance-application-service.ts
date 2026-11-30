import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { toNotificationClientDTO } from '../use-cases/commands/notification-dto-converters';
import type { INotificationRepository } from '../../domain/repositories';

export class NotificationMaintenanceApplicationService {
  constructor(private readonly notificationRepository: INotificationRepository) {}

  async markAsUnread(id: string, identityId: string): Promise<Result<NotificationClientDTO>> {
    const notification = await this.notificationRepository.findByIdForIdentity(identityId, id);
    if (!notification) return fail({ code: 'NOT_FOUND', message: 'notification not found' });
    notification.markAsUnread();
    await this.notificationRepository.save(notification);
    return ok(toNotificationClientDTO(notification.toServerDTO()));
  }

  /** Clear only read, resolved notifications, retaining tombstones for synchronization. */
  async cleanupResolvedNotifications(
    identityId: string,
    candidates: ReadonlyMap<string, NotificationClientDTO>,
  ): Promise<Result<{ deletedCount: number }>> {
    const records = await this.notificationRepository.findByIdentityId(identityId, {
      includeDeleted: false,
      includeRead: true,
      archiveState: 'all',
    });
    const eligible = records.filter((record) => {
      const current = record.toServerDTO();
      const candidate = candidates.get(String(current.id));
      return (
        candidate &&
        current.identityId === identityId &&
        current.isRead &&
        current.deletedAt === null &&
        current.version === candidate.version &&
        current.updatedAt === candidate.updatedAt
      );
    });
    let deletedCount = 0;
    for (const record of eligible) {
      const current = record.toServerDTO();
      record.softDelete();
      if (
        await this.notificationRepository.softDeleteReadIfUnchanged(
          record,
          current.version,
          current.updatedAt,
        )
      )
        deletedCount++;
    }
    return ok({ deletedCount });
  }
}
