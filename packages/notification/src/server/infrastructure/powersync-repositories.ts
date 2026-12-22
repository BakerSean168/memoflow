/**
 * Shared Notification PowerSync repository factory (#1689 M2).
 *
 * Kept separate from the desktop convenience module so the mobile narrow
 * export can compose repositories (and the profile closure gate) without
 * pulling desktop transport or host-worker code into the WebView bundle.
 */
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import type { NotificationMetricsService } from '../domain/services/notification-metrics-service';
import type {
  INotificationInteractionRepository,
  INotificationPreferenceRepository,
  INotificationRepository,
} from '../domain/repositories';
import type { NotificationReliableOperationPort } from './runtime/notification.runtime';
import {
  NotificationInteractionPowerSyncRepository,
  NotificationRequestedPowerSyncWriterAdapter,
  PowerSyncNotificationPreferenceRepository,
  PowerSyncNotificationReliableAdapter,
  PowerSyncNotificationRepository,
} from './adapters/powersync';

/**
 * Host-facing notification repository set for the PowerSync lane.
 * 面向宿主暴露的 PowerSync lane 通知仓储集合。
 *
 * Contains the three domain repositories and the reliable-operation adapter
 * (the durable-runtime ingredient). `closureChecker` is intentionally NOT part
 * of the set: it is a host-owned port that composers build from the profile DB
 * via `createPowerSyncClosureChecker` and pass explicitly.
 */
export interface NotificationPowerSyncRepositorySet {
  readonly notificationRepository: INotificationRepository;
  readonly notificationPreferenceRepository: INotificationPreferenceRepository;
  readonly notificationInteractionRepository: INotificationInteractionRepository;
  readonly reliableAdapter: NotificationReliableOperationPort;
  /**
   * Durable NotificationRequested writer for business handlers (NOTIF-3301).
   * Enqueues `notification.requested` envelopes into the shared outbox_messages
   * table consumed by the durable runtime.
   */
  readonly requestedWriter: NotificationRequestedWriterPort;
}

/**
 * Creates PowerSync-backed notification repositories.
 * 创建基于 PowerSync 的通知仓储。
 *
 * Shared by the desktop convenience factory and the mobile narrow export.
 */
export function createNotificationPowerSyncRepositories(
  db: IElectronDatabase,
  metricsService?: NotificationMetricsService,
  scope: 'shared' | 'desktop-local' = 'shared',
): NotificationPowerSyncRepositorySet {
  return {
    notificationRepository: new PowerSyncNotificationRepository(db, metricsService, scope),
    notificationPreferenceRepository: new PowerSyncNotificationPreferenceRepository(db),
    notificationInteractionRepository: new NotificationInteractionPowerSyncRepository(db, scope),
    reliableAdapter: new PowerSyncNotificationReliableAdapter(db, metricsService, scope),
    requestedWriter: new NotificationRequestedPowerSyncWriterAdapter(db, scope),
  };
}

/**
 * PowerSync closure gate: fails closed when the local Account row is
 * missing/not Active or a local closure-request marker exists.
 */
export function createPowerSyncClosureChecker(
  db: IElectronDatabase,
): (identityId: string) => Promise<boolean> {
  return async (identityId: string): Promise<boolean> => {
    try {
      const row = await db.getOptional<{ status: string }>(
        'SELECT status FROM accounts WHERE id = ? LIMIT 1',
        [identityId],
      );
      if (!row || row.status !== 'Active') {
        return true;
      }
      const marker = await db.getOptional<{ identity_id: string }>(
        'SELECT identity_id FROM account_closure_requested WHERE identity_id = ? LIMIT 1',
        [identityId],
      );
      return marker !== null;
    } catch {
      return true; // fail-closed on query failure
    }
  };
}
