/**
 * DI Barrel — re-exports all injection keys, types, and navigation defaults.
 *
 * @module di
 */
export * from './keys';
export type * from './types';
export { defaultModuleCapsules } from './navigation';

export { createAccountUiHost, installAccountUiHost } from './account-ui-host';
export {
  createDesktopAccountAvatarStore,
  createWebAccountAvatarStore,
} from './account-avatar-store';
export {
  createDesktopCloudAvatarSyncStore,
  createWebCloudAvatarSyncStore,
} from './cloud-avatar-sync-store';
export { createGoalUiHost, installGoalUiHost } from './goal-ui-host';
export { createTaskUiHost, installTaskUiHost } from './task-ui-host';
export { createNotificationUiHost, installNotificationUiHost } from './notification-ui-host';
export { createSettingUiHost, installSettingUiHost } from './setting-ui-host';
export { createRepositoryUiHost, installRepositoryUiHost } from './repository-ui-host';
export { createRoutineUiHost, installRoutineUiHost } from './routine-ui-host';
export { createScheduleUiHost, installScheduleUiHost } from './schedule-ui-host';
export { installPlatformRendererHost } from './platform-ui-host';
export { createLocalAgentIpcClient, installLocalAgentSettings } from './local-agent';
