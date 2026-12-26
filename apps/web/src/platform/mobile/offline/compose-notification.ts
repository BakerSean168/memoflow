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
import { classifyMobileReminderNotificationKey } from './reminder-ownership';

export interface ComposeNotificationDeliveryOptions {
  readonly deliverer?: NotificationChannelDeliverer;
  readonly createDeliverer?: (deps: {
    readonly preferenceRepository: INotificationPreferenceRepository;
  }) => NotificationChannelDeliverer;
  readonly startWorker?: boolean;
  readonly allowsLocalNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  /**
   * Installs a late-bound `allowsLocalNotification` gate so the host can bind
   * reminder allowance after creating participants and running startup catch-up.
   */
  readonly deferLocalNotificationGate?: boolean;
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
  let allowsLocalNotification = deliveryOptions?.allowsLocalNotification;
  const shouldInstallGate =
    deliveryOptions?.allowsLocalNotification !== undefined ||
    deliveryOptions?.deferLocalNotificationGate === true;
  const allowsLocalNotificationGate = shouldInstallGate
    ? async (identityId: string, idempotencyKey: string): Promise<boolean> => {
        if (!classifyMobileReminderNotificationKey(idempotencyKey)) return true;
        if (!allowsLocalNotification) return false;
        return allowsLocalNotification(identityId, idempotencyKey);
      }
    : undefined;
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
        allowsLocalNotification: allowsLocalNotificationGate,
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
        allowsLocalNotification: allowsLocalNotificationGate,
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
      preferenceRepository: repositories.notificationPreferenceRepository,
      requestedWriter: repositories.requestedWriter,
      setAllowsLocalNotification: (
        checker?: (identityId: string, idempotencyKey: string) => Promise<boolean>,
      ) => {
        allowsLocalNotification = checker;
      },
      start: () => instance.start(),
      tick: () => durableRuntime.tick(),
      dispose: () => instance.dispose(),
    };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
