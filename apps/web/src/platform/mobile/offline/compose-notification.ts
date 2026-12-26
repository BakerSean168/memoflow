import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createNotificationDurableRuntime,
  createNotificationModule,
  createNotificationPowerSyncRepositories,
  createNotificationRuntimeContribution,
  createPowerSyncClosureChecker,
  NotificationController,
  type INotificationPreferenceRepository,
  type NotificationChannelDeliverer,
} from '@memoflow/notification/mobile';
import type { UserTimeContextPort } from '@memoflow/time';
import { createOfflineNotificationClient } from './offline-notification-client';

export interface ComposeNotificationDeliveryOptions {
  readonly deliverer?: NotificationChannelDeliverer;
  readonly createDeliverer?: (deps: {
    readonly preferenceRepository: INotificationPreferenceRepository;
  }) => NotificationChannelDeliverer;
  readonly startWorker?: boolean;
}

export async function composeNotification(
  db: IElectronDatabase,
  userTimeContextPort: UserTimeContextPort,
  getIdentityId: () => string,
  requestSync: () => void,
  deliveryOptions?: ComposeNotificationDeliveryOptions,
) {
  const { createNotificationClientService } = await import('@memoflow/notification-client');
  const repositories = createNotificationPowerSyncRepositories(db);
  const closureChecker = createPowerSyncClosureChecker(db);
  const deliverer =
    deliveryOptions?.deliverer ??
    deliveryOptions?.createDeliverer?.({
      preferenceRepository: repositories.notificationPreferenceRepository,
    });
  const durableRuntime = deliverer
    ? createNotificationRuntimeContribution({
        repository: repositories.notificationRepository,
        preferenceRepository: repositories.notificationPreferenceRepository,
        closureChecker,
        userTimeContextPort,
        reliableAdapter: repositories.reliableAdapter,
        delivererRegistry: {
          InApp: deliverer,
          'in-app': deliverer,
          Push: deliverer,
          push: deliverer,
          Desktop: deliverer,
          desktop: deliverer,
        },
        channelCapabilities: [
          { channelType: 'InApp', status: 'available' },
          { channelType: 'Push', status: 'available', requiredInProduction: false },
          { channelType: 'Desktop', status: 'available', requiredInProduction: false },
        ],
      })
    : createNotificationDurableRuntime({
        notificationRepository: repositories.notificationRepository,
        preferenceRepository: repositories.notificationPreferenceRepository,
        closureChecker,
        userTimeContextPort,
        reliableAdapter: repositories.reliableAdapter,
        // Legacy/fallback path when no mobile deliverer is supplied: inbox fact
        // path only; durable worker stays created but unstarted.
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
    if (deliverer && deliveryOptions?.startWorker !== false) {
      instance.start();
    }
    return {
      client: createNotificationClientService(apiClient),
      start: () => instance.start(),
      tick: () => durableRuntime.tick(),
      dispose: () => instance.dispose(),
    };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
