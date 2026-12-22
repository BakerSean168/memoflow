import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createNotificationDurableRuntime,
  createNotificationModule,
  createNotificationPowerSyncRepositories,
  createPowerSyncClosureChecker,
  NotificationController,
} from '@memoflow/notification/mobile';
import type { UserTimeContextPort } from '@memoflow/time';
import { createOfflineNotificationClient } from './offline-notification-client';

export async function composeNotification(
  db: IElectronDatabase,
  userTimeContextPort: UserTimeContextPort,
  getIdentityId: () => string,
  requestSync: () => void,
) {
  const { createNotificationClientService } = await import('@memoflow/notification-client');
  const repositories = createNotificationPowerSyncRepositories(db);
  const closureChecker = createPowerSyncClosureChecker(db);
  const durableRuntime = createNotificationDurableRuntime({
    notificationRepository: repositories.notificationRepository,
    preferenceRepository: repositories.notificationPreferenceRepository,
    closureChecker,
    userTimeContextPort,
    reliableAdapter: repositories.reliableAdapter,
    // Mobile local notification delivery is not wired yet; only the inbox fact
    // path is composed. The durable worker is created but never started.
    channelCapabilities: [{ channelType: 'InApp', status: 'available' }],
  });
  const instance = createNotificationModule({
    notificationRepository: repositories.notificationRepository,
    preferenceRepository: repositories.notificationPreferenceRepository,
    interactionRepository: repositories.notificationInteractionRepository,
    closureChecker,
    userTimeContextPort,
    durableRuntime,
    runtimeContributions: [durableRuntime],
  });
  try {
    const controller = new NotificationController(instance.api);
    const apiClient = createOfflineNotificationClient(controller, getIdentityId, requestSync);
    return {
      client: createNotificationClientService(apiClient),
      dispose: () => instance.dispose(),
    };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
