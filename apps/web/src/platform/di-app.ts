import { CLOUD_ACCOUNT_SECURITY_KEY } from '@memoflow/account-ui/host';
import {
  installAccountUiHost,
  installGoalUiHost,
  installAiUiHost,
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

import { ref, type App } from 'vue';
import type { ExecuteNotificationActionReq } from '@memoflow/notification-contracts';
import { createCloudAuthHttpClient, createExternalAgentHttpClient } from '@memoflow/cloud-auth';
import { EXTERNAL_AGENT_SERVICE_KEY } from '@memoflow/app-vue/di';
import {
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  createGoalDraftCheckpointStore,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  NOTIFICATION_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  DATA_PORTABILITY_SERVICE_KEY,
  AI_CLIENT_KEY,
  AI_AGENT_REGISTRY_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  TASK_SERVICE_KEY,
  MODULE_CAPSULES_KEY,
  LOGOUT_HANDLER_KEY,
  ASSISTANT_SURFACE_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
  defaultModuleCapsules,
  useAuthenticationStore,
  ACCOUNT_AVATAR_STORE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  createWebAccountAvatarStore,
  createWebCloudAvatarSyncStore,
} from '@memoflow/app-vue/web-core';
import { getResultHttpClient, handleWebSessionInvalid, webExpectedIdentity } from './http';
import { getWebRuntime } from './mobile/runtime';
import { getMobileTaskOfflineRuntime, shutdownMobileTaskOffline } from './mobile/offline/runtime';
import { createLazyService } from './lazy-service';
import { clearWebServerStateIdentity } from './server-state';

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

const goalService = createLazyService(async () => {
  const { createGoalHttpClient } = await import('@memoflow/goal-client');
  return createGoalHttpClient(getResultHttpClient());
});

const labelService = createLazyService(async () => {
  const { createLabelHttpClient } = await import('@memoflow/label/client');
  return createLabelHttpClient(getResultHttpClient());
});

const goalKnowledgeService = createLazyService(async () => {
  const { createGoalKnowledgeHttpClient } = await import('@memoflow/relation/client');
  return createGoalKnowledgeHttpClient(getResultHttpClient());
});

const notificationService = createLazyService(async () => {
  const { createNotificationHttpClient } = await import('@memoflow/notification-client');
  return createNotificationHttpClient(getResultHttpClient());
});

export function executeWebNotificationAction(request: ExecuteNotificationActionReq) {
  return notificationService.executeAction(request);
}

const repositoryService = createLazyService(async () => {
  const { createRepositoryHttpClient } = await import('@memoflow/repository-client');
  return createRepositoryHttpClient(getResultHttpClient());
});

const routineService = createLazyService(async () => {
  const { createRoutineHttpClient } = await import('@memoflow/routine-client');
  return createRoutineHttpClient(getResultHttpClient());
});

const scheduleService = createLazyService(async () => {
  const { createScheduleHttpClient } = await import('@memoflow/schedule-client');
  return createScheduleHttpClient(getResultHttpClient());
});

const settingService = createLazyService(async () => {
  const { createSettingHttpClient } = await import('@memoflow/setting-client');
  return createSettingHttpClient(getResultHttpClient());
});

const dataPortabilityService = createLazyService(async () => {
  const { createDataPortabilityHttpClient } = await import('@memoflow/data-portability/client');
  return createDataPortabilityHttpClient(getResultHttpClient());
});

const aiClient = createLazyService(async () => {
  const { createAIHttpClient } = await import('@memoflow/ai-client');
  return createAIHttpClient(getResultHttpClient());
});

const agentRegistryClient = createLazyService(async () => {
  const { createAgentRegistryHttpClient } = await import('@memoflow/ai-client');
  return createAgentRegistryHttpClient(getResultHttpClient());
});

const aiAssistantRuntime = createLazyService(async () => {
  const { createAssistantRuntimeHttpClient } = await import('@memoflow/ai-client');
  return createAssistantRuntimeHttpClient(getResultHttpClient());
});

const aiWorkflowRuntime = createLazyService(async () => {
  const { createWorkflowRuntimeHttpClient } = await import('@memoflow/ai-client');
  return createWorkflowRuntimeHttpClient(getResultHttpClient());
});

const aiRuntimeUsage = createLazyService(async () => {
  const { createRuntimeUsageHttpClient } = await import('@memoflow/ai-client');
  return createRuntimeUsageHttpClient(getResultHttpClient());
});

const taskService = createLazyService(async () => {
  const offline = getMobileTaskOfflineRuntime();
  if (offline) return offline.taskClient;
  const { createTaskHttpClient } = await import('@memoflow/task-client');
  return createTaskHttpClient(getResultHttpClient());
});

export function installAppServices(app: App): void {
  const runtime = getWebRuntime();
  const authService = createAuthService();
  installAccountUiHost(app);
  installGoalUiHost(app);
  installAiUiHost(app);
  installTaskUiHost(app);
  installNotificationUiHost(app);
  installRepositoryUiHost(app);
  installRoutineUiHost(app);
  installScheduleUiHost(app);
  app.provide(ACCOUNT_SERVICE_KEY, accountService);
  app.provide(AUTH_SERVICE_KEY, authService);
  app.provide(CLOUD_ACCOUNT_SECURITY_KEY, authService);
  app.provide(ACCOUNT_AVATAR_STORE_KEY, createWebAccountAvatarStore());
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY, createWebCloudAvatarSyncStore());
  app.provide(
    EXTERNAL_AGENT_SERVICE_KEY,
    createExternalAgentHttpClient(runtime.authBaseUrl, {
      expectedIdentityProvider: webExpectedIdentity,
      tokenProvider: runtime.tokenProvider,
      credentials: runtime.withCredentials ? 'include' : 'omit',
    }),
  );
  app.provide(GOAL_SERVICE_KEY, goalService);
  app.provide(
    GOAL_DRAFT_CHECKPOINT_KEY,
    createGoalDraftCheckpointStore(() => {
      const identity = useAuthenticationStore().getIdentityId;
      return identity ? `web:${identity}` : null;
    }),
  );
  app.provide(GOAL_KNOWLEDGE_SERVICE_KEY, goalKnowledgeService);
  app.provide(LABEL_SERVICE_KEY, labelService);
  app.provide(NOTIFICATION_SERVICE_KEY, notificationService);
  app.provide(REPOSITORY_SERVICE_KEY, repositoryService);
  app.provide(ROUTINE_SERVICE_KEY, routineService);
  app.provide(SCHEDULE_SERVICE_KEY, scheduleService);
  app.provide(SETTING_SERVICE_KEY, settingService);
  app.provide(DATA_PORTABILITY_SERVICE_KEY, dataPortabilityService);
  app.provide(AI_CLIENT_KEY, aiClient);
  app.provide(AI_AGENT_REGISTRY_KEY, agentRegistryClient);
  app.provide(AI_CONFIGURATION_REVISION_KEY, ref(0));
  app.provide(AI_ASSISTANT_RUNTIME_KEY, aiAssistantRuntime);
  app.provide(AI_RUNTIME_USAGE_KEY, aiRuntimeUsage);
  app.provide(AI_WORKFLOW_RUNTIME_KEY, aiWorkflowRuntime);
  app.provide(TASK_SERVICE_KEY, taskService);

  // V2 shell capsule navigation (UI_REDESIGN_V2_PLAN §2.2 / Brief §12-4)
  app.provide(MODULE_CAPSULES_KEY, defaultModuleCapsules);
  // Residual 349: Web host advertises the 'web' assistant surface to shared Vue.
  app.provide(ASSISTANT_SURFACE_KEY, 'web');
  // #1685 切片 4：「我」页账号区展示当前服务器地址。浏览器页即页面同源 origin；
  // 打包壳里是用户选中的服务器地址（`https://localhost` 不算）。
  app.provide(RUNTIME_SERVER_ADDRESS_KEY, {
    baseUrl: getWebRuntime().mode === 'bundled' ? getWebRuntime().authBaseUrl : null,
  });
  app.provide(LOGOUT_HANDLER_KEY, async () => {
    const authStore = useAuthenticationStore();
    // Stop realtime/offline sources first, then clear the identity cache (plan §3.1).
    await shutdownMobileTaskOffline().catch(() => undefined);
    const result = await authService.signOut();
    if (!result.ok && result.error.code !== 'UNAUTHORIZED' && result.error.code !== 'CONFLICT') {
      // 撤销失败（非会话已失效）：保留界面与身份，抛错供调用方提示重试，
      // 不再清界面报成功而服务端会话仍有效。
      throw result.error;
    }
    clearWebServerStateIdentity(authStore.getIdentityId ?? '');
    authStore.reset();
    window.location.replace('/auth');
  });
}
