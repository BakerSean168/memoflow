// Schedule and Setting surfaces are hosted by this composition root
// (Issue #630 §4.4 / §4.9).
// Repository surfaces are hosted by this composition root (Issue #630 §4.7).
import './di/repository-ui-host';

// Schedule surfaces are hosted by this composition root (Issue #630 §4.4).
// The binder is explicit: importing the DI module no longer has side effects.
import { installScheduleUiHost } from './di/schedule-ui-host';

installScheduleUiHost();

// Setting surfaces are hosted by this composition root (Issue #630 §4.9).
// Same explicit-install contract as Schedule: the DI module only declares the
// binder, so a bare side-effect import never assigns `settingUiHost`. Without
// this call `useThemeSync` -> `applyThemeMode` dereferences `undefined` while
// the renderer root is still in setup, which aborts the mount before AppShell
// renders (packaged smoke: blank window, no DOM).
import { installSettingUiHost } from './di/setting-ui-host';

installSettingUiHost();

// ── DI ──
export {
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  NOTIFICATION_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  AI_CLIENT_KEY,
  AI_AGENT_REGISTRY_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  TASK_SERVICE_KEY,
  DESKTOP_AUTH_API_KEY,
  DESKTOP_BRIDGE_KEY,
  type ElectronBridge,
  MODULE_CAPSULES_KEY,
  PLUGIN_NAV_ENTRIES_KEY,
  LOGOUT_HANDLER_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
} from './di/keys';
export type { PluginNavEntry } from './di/types';
export { defaultModuleCapsules } from './di/navigation';

// ── Plugins ──
export { createI18nPlugin, loadLocaleMessages } from './plugins/i18n';

// ── Layouts ──
// V2 shell (UI redesign): AppShell replaced MainLayout as the root of the
// authenticated route tree (S1 switch, UI_REDESIGN_V2_PLAN §10).
export { default as AuthLayout } from './layouts/AuthLayout.vue';
export * from './layouts/shell';
export { default as DesktopProfileAccessView } from './views/DesktopProfileAccessView.vue';

// ── Shared ──
export { readDesktopAccessSnapshot } from './shared/utils/desktop-profile-access';
export { GlobalErrorBoundary, GlobalProgressBar } from './shared/components';
export { useDesktopWindowControls } from './shared/composables/useDesktopWindowControls';

// ── Router ──
export { createAppRouter } from './router';

// ── Stores (consumed by app containers for DI/provide) ──
export { useAccountStore, useAuthenticationStore } from '@memoflow/account-ui';
export { useGoalStore } from '@memoflow/goal-ui';
export { useTaskStore } from '@memoflow/task-ui';
export { useScheduleStore } from '@memoflow/schedule-ui';
export { useNotificationStore } from '@memoflow/notification-ui';
export { usePresentationPreferenceStore, UserSettingsView } from '@memoflow/setting-ui';

// ── Startup hooks ──
export {
  createNotificationStartupHook,
  createNotificationSseInvalidationSource,
  type NotificationStartupHookOptions,
  type NotificationSseInvalidationSourceOptions,
} from '@memoflow/notification-ui';
export { createGoalStartupHook } from '@memoflow/goal-ui';

// ── Server-state (RefArch Phase 5 Query Cache pilots) ──
// Host composition surface only (§3.6): feature query keys and cache-patch helpers stay
// internal; TanStack internals are not part of the package public contract.
export {
  createServerStateRuntime,
  createServerStateRuntimePolicy,
  installServerStateRuntime,
  type RuntimeLane,
  type ServerStateInvalidation,
  type ServerStateInvalidationDispatcher,
  type ServerStateRuntime,
  type ServerStateRuntimePolicy,
} from './platform/server-state';

// ── Theme / presentation ──
export {
  applyAccent,
  applyThemeMode,
  useLocaleSync,
  usePresentationBootstrap,
  useThemeSync,
} from '@memoflow/setting-ui';
