/**
 * Browser/mobile-safe Notification runtime seam (#1689 M2).
 *
 * Exposes only the transport-neutral module root, the PowerSync repositories,
 * the durable runtime seam, the Schedule notification port and the shared
 * transport controller. Every export is imported from its concrete module —
 * NOT the `server/infrastructure` barrel — so Prisma adapters,
 * `@memoflow/database`, Express, Electron and Node builtins never enter the
 * Capacitor WebView bundle.
 */
export {
  createNotificationModule,
  createNotificationUseCases,
  type NotificationModuleDependencies,
  type NotificationModuleInstance,
  type NotificationModuleRuntimeContribution,
  type NotificationModuleUseCases,
  type NotificationRuntimeContributionsInput,
} from '../server/infrastructure/notification.module';
export {
  createNotificationPowerSyncRepositories,
  createPowerSyncClosureChecker,
  type NotificationPowerSyncRepositorySet,
} from '../server/infrastructure/powersync-repositories';
export {
  createNotificationScheduleNotificationPort,
  type CreateNotificationScheduleNotificationPortDeps,
} from '../server/infrastructure/schedule-notification-port';
export {
  createMobileReminderNotificationPort,
  revokeScopedNotification,
  type CreateMobileReminderNotificationPortOptions,
  type MobileReminderNotificationScope,
} from '../server/infrastructure/adapters/powersync/mobile-reminder-notification-port';
export type { ScheduleNotificationPort } from '../schedule-execution/index';
export {
  createNotificationDurableRuntime,
  createNotificationRuntimeContribution,
  type ChannelCapabilitySpec,
  type NotificationChannelDeliverer,
  type NotificationDurableRuntimePort,
  type NotificationReliableOperationPort,
} from '../server/infrastructure/runtime/notification.runtime';
export type {
  NotificationInboxPort,
  NotificationSseDeliveryEvent,
} from '../server/application/notification-inbox.port';
export type { NotificationOperationsPort } from '../server/application/notification-operations.port';
export type {
  INotificationRepository,
  NotificationDeliveryUsage,
  NotificationOutboxDispatchPlan,
} from '../server/domain/repositories/i-notification-repository';
export type { INotificationPreferenceRepository } from '../server/domain/repositories/i-notification-preference-repository';
export type {
  INotificationInteractionRepository,
  RecordNotificationInteractionInput,
} from '../server/domain/repositories/i-notification-interaction-repository';
export { NotificationController } from '../server/transport/notification.controller';
export { Notification } from '../server/domain/aggregates/notification';
export { NotificationPreference } from '../server/domain/aggregates/notification-preference';
