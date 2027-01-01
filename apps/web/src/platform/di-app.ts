import { CLOUD_ACCOUNT_SECURITY_KEY } from '@memoflow/account-ui/host';
import {
  installAccountUiHost,
  installGoalUiHost,
  installNotificationUiHost,
  installRepositoryUiHost,
  installRoutineUiHost,
  installScheduleUiHost,
  installTaskUiHost,
} from '@memoflow/app-vue/di';
/**
 * Web Platform - full app DI container.
 *
 * Feature services are created via each package's public client seam.
 * Feature services are created via each package's public `client` seam.
 * Heavy feature services are loaded on demand so the post-login app shell
 * does not pay for every module up front.
 */

import { watch, type App } from 'vue';
import type { ExecuteNotificationActionReq } from '@memoflow/notification-contracts';
import { createCloudAuthHttpClient, createExternalAgentHttpClient } from '@memoflow/cloud-auth';
import { EXTERNAL_AGENT_SERVICE_KEY } from '@memoflow/app-vue/di';
import {
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  createGoalDraftCheckpointStore,
  type GoalDraftCheckpointStore,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  NOTIFICATION_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  DATA_PORTABILITY_SERVICE_KEY,
  TASK_SERVICE_KEY,
  MODULE_CAPSULES_KEY,
  LOGOUT_HANDLER_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
  MOBILE_NOTIFICATION_PORT_KEY,
  type MobileNotificationPort,
  MOBILE_GUEST_MERGE_PORT_KEY,
  MOBILE_UPDATE_PORT_KEY,
  defaultModuleCapsules,
  useAuthenticationStore,
  ACCOUNT_AVATAR_STORE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  createWebAccountAvatarStore,
  createWebCloudAvatarSyncStore,
} from '@memoflow/app-vue/web-core';
import {
  cleanupWebSession,
  completeWebLogout,
  getResultHttpClient,
  handleWebSessionInvalid,
  registerWebSessionCleanupCallback,
  webExpectedIdentity,
} from './http';
import { getWebRuntime, isGuestRuntime } from './mobile/runtime';
import { readGuestProfile } from './mobile/guest-profile';
import { createGoalDraftScopeGuard, resolveGoalDraftScope } from './mobile/goal-draft-scope';
import { createOfflineService } from './mobile/offline/offline-service';
import { getCapacitorGlobal } from './mobile/capacitor';
import {
  resolveNativeNotificationBridgeFromCapacitor,
  type NativeNotificationBridge,
  type NotificationClickPayload,
} from './mobile/notifications/native';
import { createNotificationPermissionController } from './mobile/notifications/permission';
import { createMobileNotificationPresentation } from './mobile/notifications/presentation';
import { readGuestProfile as readNotificationGuest } from './mobile/guest-profile';
import { setMobileNotificationHost } from './mobile/notifications/delivery';
import { getMobileTaskOfflineRuntime, shutdownMobileTaskOffline } from './mobile/offline/runtime';
import { createMobileUpdateService } from './mobile/update/service';
import {
  createMobileGuestMergeController,
  type MobileGuestMergeController,
} from './mobile/guest-merge';
import { createLazyService } from './lazy-service';
import { clearWebServerStateIdentity } from './server-state';

export interface InstallMobileNotificationPortOptions {
  readonly getIdentityId: () => string | null;
  readonly onOpenNotification?: (payload?: NotificationClickPayload) => void;
  readonly bridge?: NativeNotificationBridge;
}

export interface InstalledMobileNotificationHandle {
  readonly port: MobileNotificationPort;
  syncIdentity(nextIdentityId?: string | null): void;
  reset(): void;
  dispose(): void;
}

/**
 * Install the mobile notification port (#1690 E3-b). Standalone factory kept
 * separate from E2-b pairing/T3 wiring so merge ordering stays conflict-free.
 * Outside Capacitor native hosts, the permission state resolves to `unavailable`
 * and reminders degrade cleanly to in-app banners.
 */
export function installMobileNotificationPort(
  app: Pick<App, 'provide'>,
  options: InstallMobileNotificationPortOptions,
): InstalledMobileNotificationHandle {
  const runtime = getWebRuntime();
  if (runtime.mode === 'bundled' && runtime.selection.kind === 'guest') {
    const guest = readNotificationGuest();
    options = { ...options, getIdentityId: () => guest?.identityId ?? null };
  }
  const bridge =
    options.bridge ?? resolveNativeNotificationBridgeFromCapacitor(getCapacitorGlobal());
  const permissionController = createNotificationPermissionController({ bridge });
  const presentation = createMobileNotificationPresentation({
    permissionController,
    getIdentityId: options.getIdentityId,
    onOpenNotification: (payload) => options.onOpenNotification?.(payload),
  });
  const unsubscribeNativeClick = bridge?.subscribe((payload) => {
    presentation.handleNativeClick(payload);
  });
  setMobileNotificationHost({
    presentation,
    permissionController,
    bridge,
  });
  app.provide(MOBILE_NOTIFICATION_PORT_KEY, presentation.port);
  return {
    port: presentation.port,
    syncIdentity(nextIdentityId) {
      presentation.syncIdentity(nextIdentityId);
    },
    reset() {
      presentation.clearForIdentity();
      presentation.syncIdentity(null);
    },
    dispose() {
      unsubscribeNativeClick?.();
      setMobileNotificationHost(null);
      presentation.dispose();
    },
  };
}

function createAuthService() {
  const runtime = getWebRuntime();
  return createCloudAuthHttpClient({
    baseUrl: runtime.authBaseUrl,
    // Mobile switches servers after discovery; resolve per request.
    baseUrlProvider: () => getWebRuntime().authBaseUrl,
    tokenProvider: getWebRuntime().tokenProvider,
    onTokenReceived: (token) => getWebRuntime().persistToken(token),
    credentials: runtime.withCredentials ? 'include' : 'omit',
    expectedIdentityProvider: webExpectedIdentity,
    onUnauthorized: handleWebSessionInvalid,
  });
}

const accountService = createLazyService(async () => {
  const { createAccountHttpClient } = await import('@memoflow/account-client');
  return createAccountHttpClient(getResultHttpClient());
});

const goalService = createOfflineService(
  async () => {
    const { createGoalHttpClient } = await import('@memoflow/goal-client');
    return createGoalHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.goalClient,
);

const labelService = createOfflineService(
  async () => {
    const { createLabelHttpClient } = await import('@memoflow/label/client');
    return createLabelHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.labelClient,
);

const goalKnowledgeService = createLazyService(async () => {
  const { createGoalKnowledgeHttpClient } = await import('@memoflow/relation/client');
  return createGoalKnowledgeHttpClient(getResultHttpClient());
});

const notificationService = createOfflineService(
  async () => {
    const { createNotificationHttpClient } = await import('@memoflow/notification-client');
    return createNotificationHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.notificationClient,
);

export function executeWebNotificationAction(request: ExecuteNotificationActionReq) {
  return notificationService.executeAction(request);
}

const repositoryService = createLazyService(async () => {
  const { createRepositoryHttpClient } = await import('@memoflow/repository-client');
  return createRepositoryHttpClient(getResultHttpClient());
});

const routineService = createOfflineService(
  async () => {
    const { createRoutineHttpClient } = await import('@memoflow/routine-client');
    return createRoutineHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.routineClient,
);

const scheduleService = createOfflineService(
  async () => {
    const { createScheduleHttpClient } = await import('@memoflow/schedule-client');
    return createScheduleHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.scheduleClient,
);

const settingService = createOfflineService(
  async () => {
    const { createSettingHttpClient } = await import('@memoflow/setting-client');
    return createSettingHttpClient(getResultHttpClient());
  },
  () => undefined,
);

const dataPortabilityService = createLazyService(async () => {
  const { createDataPortabilityHttpClient } = await import('@memoflow/data-portability/client');
  return createDataPortabilityHttpClient(getResultHttpClient());
});

const taskService = createOfflineService(
  async () => {
    const { createTaskHttpClient } = await import('@memoflow/task-client');
    return createTaskHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.taskClient,
);

let activeMobileGuestMergeController: MobileGuestMergeController | null = null;

/** Independent DI factory for mobile guest-to-account merge (#1689 / #1690 E2-b). */
export function installMobileGuestMerge(app: Pick<App, 'provide'>): MobileGuestMergeController {
  const controller = createMobileGuestMergeController({
    getTargetDatabase: () => getMobileTaskOfflineRuntime()?.dbFilename,
    isBundled: () => getWebRuntime().mode === 'bundled',
    isGuestMode: () => getWebRuntime().selection.kind === 'guest',
    isAuthenticated: () => useAuthenticationStore().isAuthenticated,
    getTargetIdentityId: () => useAuthenticationStore().getIdentityId ?? null,
    getTargetAccountLabel: () => {
      const auth = useAuthenticationStore();
      const name = auth.currentIdentity?.name?.trim();
      if (name) return name;
      const email = auth.currentIdentity?.email?.trim();
      if (email) return email.split('@')[0] || email;
      return '';
    },
    getTargetDb: () => {
      const offline = getMobileTaskOfflineRuntime();
      if (!offline) return null;
      return offline.electronDb;
    },
    getSyncState: async () => {
      const offline = getMobileTaskOfflineRuntime();
      if (!offline) return { connected: false, pendingUploadCount: 0 };
      const pendingUploadCount = await offline.getPendingUploadCount();
      return {
        connected: offline.isConnected(),
        pendingUploadCount,
      };
    },
    requestSync: (reason) => getMobileTaskOfflineRuntime()?.requestSync(reason),
  });
  activeMobileGuestMergeController = controller;
  app.provide(MOBILE_GUEST_MERGE_PORT_KEY, controller);
  return controller;
}

export function getMobileGuestMergeController(): MobileGuestMergeController | null {
  return activeMobileGuestMergeController;
}

/**
 * Resolve the active Goal draft isolation scope (#1689 F3).
 * - Web browser keeps the existing `web:<identityId>` scope.
 * - Bundled mobile reuses the opened local database scope when available,
 *   and otherwise derives the guest or cloud scope without cross-lane fallback.
 */
export function resolveCurrentGoalDraftScope(): string | null {
  const runtime = getWebRuntime();
  if (runtime.mode !== 'bundled') {
    return resolveGoalDraftScope({
      mode: 'web',
      identityId: useAuthenticationStore().getIdentityId,
    });
  }
  const offline = getMobileTaskOfflineRuntime();
  if (offline) {
    return offline.getGoalDraftScope();
  }
  if (isGuestRuntime(runtime)) {
    const guest = readGuestProfile();
    return guest
      ? resolveGoalDraftScope({
          mode: 'mobile',
          serverBaseUrl: null,
          profile: guest.profile,
          identityId: guest.identityId,
          guest: true,
        })
      : null;
  }
  return resolveGoalDraftScope({
    mode: 'mobile',
    serverBaseUrl: runtime.selection.baseUrl ?? runtime.authBaseUrl,
    profile: runtime.profile,
    identityId: useAuthenticationStore().getIdentityId,
    guest: false,
  });
}

/**
 * Build the Goal draft checkpoint store guarded by the active scope (#1689 F3).
 * Rejects stale reads/writes and late completions after identity changes.
 */
export function createScopedGoalDraftCheckpointStore(
  getScope: () => string | null = resolveCurrentGoalDraftScope,
): GoalDraftCheckpointStore {
  const guard = createGoalDraftScopeGuard(getScope);
  const store = createGoalDraftCheckpointStore(() => guard.capture());
  return {
    scope: () => guard.capture(),
    load: (expectedScope) => guard.run(expectedScope, () => store.load(expectedScope)),
    write: (expectedScope, expectedVersion, content) =>
      guard.run(expectedScope, () => store.write(expectedScope, expectedVersion, content)),
  };
}

export function installAppServices(app: App): void {
  const runtime = getWebRuntime();
  const authService = createAuthService();
  installAccountUiHost(app);
  installGoalUiHost(app);
  installTaskUiHost(app);
  installNotificationUiHost(app);
  installRepositoryUiHost(app);
  installRoutineUiHost(app);
  const scheduleHost = installScheduleUiHost(app);
  if (runtime.mode === 'bundled' && scheduleHost) {
    scheduleHost.localReminder = () => getMobileTaskOfflineRuntime()?.scheduleReminders;
  }
  app.provide(ACCOUNT_SERVICE_KEY, accountService);
  app.provide(AUTH_SERVICE_KEY, authService);
  app.provide(CLOUD_ACCOUNT_SECURITY_KEY, authService);
  app.provide(ACCOUNT_AVATAR_STORE_KEY, createWebAccountAvatarStore());
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY, createWebCloudAvatarSyncStore());
  app.provide(
    EXTERNAL_AGENT_SERVICE_KEY,
    createExternalAgentHttpClient(runtime.authBaseUrl, {
      baseUrlProvider: () => runtime.authBaseUrl,
      expectedIdentityProvider: webExpectedIdentity,
      tokenProvider: runtime.tokenProvider,
      credentials: runtime.withCredentials ? 'include' : 'omit',
    }),
  );
  app.provide(GOAL_SERVICE_KEY, goalService);
  app.provide(GOAL_DRAFT_CHECKPOINT_KEY, createScopedGoalDraftCheckpointStore());
  app.provide(GOAL_KNOWLEDGE_SERVICE_KEY, goalKnowledgeService);
  app.provide(LABEL_SERVICE_KEY, labelService);
  app.provide(NOTIFICATION_SERVICE_KEY, notificationService);
  app.provide(REPOSITORY_SERVICE_KEY, repositoryService);
  app.provide(ROUTINE_SERVICE_KEY, routineService);
  app.provide(SCHEDULE_SERVICE_KEY, scheduleService);
  app.provide(SETTING_SERVICE_KEY, settingService);
  app.provide(DATA_PORTABILITY_SERVICE_KEY, dataPortabilityService);
  app.provide(TASK_SERVICE_KEY, taskService);

  // V2 shell capsule navigation (UI_REDESIGN_V2_PLAN §2.2 / Brief §12-4)
  app.provide(MODULE_CAPSULES_KEY, defaultModuleCapsules);
  // #1685 切片 4：「我」页账号区展示当前服务器地址。浏览器页即页面同源 origin；
  // 打包壳里是用户选中的服务器地址（`https://localhost` 不算）。
  app.provide(RUNTIME_SERVER_ADDRESS_KEY, {
    baseUrl: getWebRuntime().mode === 'bundled' ? getWebRuntime().authBaseUrl : null,
  });
  // #1689 / #1690 E2-b：访客登录后合并本机数据的独立控制器（仅在打包壳登录态下触发）。
  installMobileGuestMerge(app);
  const router = app.config.globalProperties.$router;
  const getCurrentIdentityId = (): string | null => {
    const authStore = useAuthenticationStore();
    return authStore.getIdentityId ?? authStore.currentIdentity?.id ?? null;
  };
  const mobileNotification = installMobileNotificationPort(app, {
    getIdentityId: getCurrentIdentityId,
    onOpenNotification: () => {
      if (router) {
        void router.push('/notifications').catch(() => undefined);
      }
    },
  });
  // #2004: Android in-app self-update. Only the bundled native shell resolves a
  // plugin-backed port; elsewhere the port stays inert and nothing is provided
  // to the shell UI. The launch check is throttled inside the controller.
  const mobileUpdate = createMobileUpdateService();
  if (mobileUpdate.available) {
    app.provide(MOBILE_UPDATE_PORT_KEY, mobileUpdate.port);
    void mobileUpdate.port.checkOnStartup().catch(() => undefined);
  }
  const stopIdentitySync = watch(
    getCurrentIdentityId,
    (nextId) => {
      mobileNotification.syncIdentity(nextId);
    },
    { immediate: false },
  );
  if ('onUnmount' in app && typeof app.onUnmount === 'function') {
    app.onUnmount(() => {
      stopIdentitySync();
    });
  }
  // #1689 F2-b：旧身份资源清理回调注册到统一会话清理协调器。主动登出与
  // 被动 401 都按同一 F2-a 顺序释放旧身份资源（离线运行时 → 实时源/通知/
  // 缓存 → 凭证 → 认证状态 → 导航）。
  registerWebSessionCleanupCallback({
    step: 'dispose-offline-runtime',
    resource: 'offline-runtime',
    run: async () => {
      await shutdownMobileTaskOffline().catch(() => undefined);
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'mobile-notification',
    run: () => {
      mobileNotification.reset();
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'guest-merge',
    run: () => {
      activeMobileGuestMergeController?.handleIdentityChange();
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'server-state',
    run: (context) => {
      clearWebServerStateIdentity(context.previousIdentity.identityId ?? '');
    },
  });
  app.provide(LOGOUT_HANDLER_KEY, async () => {
    const result = await authService.signOut();
    if (!result.ok && result.error.code !== 'UNAUTHORIZED' && result.error.code !== 'CONFLICT') {
      // 撤销失败（非会话已失效）：保留界面与身份，抛错供调用方提示重试，
      // 不再清界面报成功而服务端会话仍有效。
      throw result.error;
    }
    await completeWebLogout();
  });
}

export function bindMobileSessionInvalidation(): void {
  // #1689 F2-b：PowerSync 连接收到服务端明确的 401（而非断网/超时/5xx）时，
  // 通知统一清理协调器；事件携带旧身份时由 runtime 先行过滤，清理入口再按
  // 观测身份比对，A 的迟到事件不会清除 B。
  getMobileTaskOfflineRuntime()?.onSessionInvalid((event) => {
    void cleanupWebSession({
      observedIdentity: { identityId: event.identityId },
      reason: 'unauthorized',
    }).catch(() => undefined);
  });
}
