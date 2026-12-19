import { T3_CLIENT_KEY } from '@memoflow/ai-ui/host';
import { CLOUD_ACCOUNT_SECURITY_KEY } from '@memoflow/account-ui/host';
import {
  installAccountUiHost,
  installGoalUiHost,
  installAiUiHost,
  installSettingUiHost,
  installNotificationUiHost,
  installRepositoryUiHost,
  installRoutineUiHost,
  installScheduleUiHost,
  installTaskUiHost,
  createDesktopAccountAvatarStore,
  createDesktopCloudAvatarSyncStore,
} from '@memoflow/app-vue/di';
/**
 * Desktop Platform DI — IPC Adapter Injection
 */
import type { App } from 'vue';
import { computed, ref } from 'vue';
import { createResultIpcClient } from '@memoflow/ipc-client';
import { getI18nGlobal } from '@memoflow/app-vue/plugins/i18n';
import { createAccountIpcClient } from '@memoflow/account-client';
import { createCloudAuthIpcClient, createExternalAgentIpcClient } from '@memoflow/cloud-auth';
import { createGoalIpcClient } from '@memoflow/goal-client';
import { createGoalKnowledgeIpcClient } from '@memoflow/relation/client';
import { createLabelIpcClient } from '@memoflow/label/client';
import { createTaskIpcClient } from '@memoflow/task-client';
import { createScheduleIpcClient } from '@memoflow/schedule-client';
import { createRepositoryIpcClient } from '@memoflow/repository-client';
import { createNotificationIpcClient } from '@memoflow/notification-client';

import { createRoutineIpcClient } from '@memoflow/routine-client';
import { createSettingIpcClient } from '@memoflow/setting-client';
import {
  createAIIpcClient,
  createT3Client,
  createAssistantRuntimeIpcClient,
  createLocalAgentIpcClient,
  createAgentRegistryIpcClient,
  createAgentToolsIpcClient,
  createRuntimeUsageIpcClient,
  createWorkflowRuntimeIpcClient,
} from '@memoflow/ai-client';
import { createDataPortabilityIpcClient } from '@memoflow/data-portability/client';
import {
  ACCOUNT_SERVICE_KEY,
  ACCOUNT_AVATAR_STORE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  DESKTOP_CLOUD_AUTH_SERVICE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  TASK_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  NOTIFICATION_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  AI_CLIENT_KEY,
  AI_AGENT_REGISTRY_KEY,
  AI_AGENT_TOOLS_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  AI_LOCAL_AGENT_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  DATA_PORTABILITY_SERVICE_KEY,
  DESKTOP_AUTH_API_KEY,
  DESKTOP_BRIDGE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  DESKTOP_SYNC_STATUS_SERVICE_KEY,
  DESKTOP_STARTUP_SERVICE_KEY,
  MODULE_CAPSULES_KEY,
  LOGOUT_HANDLER_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  ASSISTANT_SURFACE_KEY,
  defaultModuleCapsules,
} from '@memoflow/app-vue/di';
import { createGoalDraftCheckpointStore } from '@memoflow/goal-ui';
import { useAccountStore, useAuthenticationStore } from '@memoflow/account-ui';
import { useConfirm } from '@memoflow/ui-vue-shadcn';
import { readDesktopAccessSnapshot } from '@memoflow/app-vue/desktop';
// Residual 941: host bridge via requireElectronBridge sole helper.
import { requireElectronBridge } from './electron-bridge';
import { clearDesktopServerStateIdentity } from './server-state';
import { createDesktopStartupService } from './desktop-startup-service';
import { createDesktopUpdateService } from './desktop-update-service';
import { createDesktopSyncStatusService } from './desktop-sync-status-service';
import {
  CloudAuthChannels,
  WindowChannels,
  type DesktopAccessSnapshot,
} from '@memoflow/desktop-contracts';
import { fromIpcResult, isOk, type IpcResult } from '@memoflow/transport-contracts/result';

function getAppT(): (key: string) => string {
  try {
    return getI18nGlobal().t;
  } catch {
    return (key: string) => key;
  }
}

function getAppTWithArgs(): (key: string, named?: Record<string, unknown>) => string {
  try {
    return getI18nGlobal().t as (key: string, named?: Record<string, unknown>) => string;
  } catch {
    return (key: string) => key;
  }
}

export function installDesktopAppServices(
  app: App,
  initialSnapshot: DesktopAccessSnapshot | null = null,
): void {
  installAccountUiHost(app);
  installGoalUiHost(app);
  installTaskUiHost();
  installNotificationUiHost(app);
  installRepositoryUiHost(app);
  installRoutineUiHost(app);
  installScheduleUiHost(app);
  const bridge = requireElectronBridge('installDesktopAppServices');

  const resultIpcClient = createResultIpcClient({ bridge });

  installAiUiHost(app);
  installSettingUiHost(true);

  app.provide(ACCOUNT_SERVICE_KEY, createAccountIpcClient(resultIpcClient));
  app.provide(ACCOUNT_AVATAR_STORE_KEY, createDesktopAccountAvatarStore(resultIpcClient));
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY, createDesktopCloudAvatarSyncStore(resultIpcClient));

  const cloudAuth = createCloudAuthIpcClient(resultIpcClient);
  app.provide(DESKTOP_CLOUD_AUTH_SERVICE_KEY, cloudAuth);
  // Issue #1030: the same settings surface as Web; the main process owns the
  // cloud session token, so connection management crosses IPC instead of cookies.
  app.provide(EXTERNAL_AGENT_SERVICE_KEY, createExternalAgentIpcClient(resultIpcClient));
  app.provide(CLOUD_ACCOUNT_SECURITY_KEY, {
    requestAccountVerification: (purpose) => cloudAuth.requestAccountVerification(purpose),
    verifyAccountVerification: (input) => cloudAuth.verifyAccountVerification(input),
    changePassword: (input) => cloudAuth.changePassword(input),
    verifyAccountPassword: (password) => cloudAuth.verifyAccountPassword(password),
    requestEmailChange: (input) => cloudAuth.requestEmailChange(input),
    listAccountSessions: () => cloudAuth.listAccountSessions(),
    revokeAccountSession: (id) => cloudAuth.revokeAccountSession(id),
    async deleteAccountPermanently(input) {
      const result = await cloudAuth.deleteAccountPermanently(input);
      if (result.ok || result.error.code === 'SIGN_OUT_PARTIAL') {
        clearDesktopServerStateIdentity(useAccountStore().getCurrentAccountId ?? '');
        useAuthenticationStore().reset();
        await bridge.invoke(WindowChannels.TRANSITION_TO_PROFILE_ACCESS);
      }
      return result;
    },
  });

  app.provide(GOAL_SERVICE_KEY, createGoalIpcClient(resultIpcClient));
  app.provide(GOAL_KNOWLEDGE_SERVICE_KEY, createGoalKnowledgeIpcClient(resultIpcClient));
  app.provide(LABEL_SERVICE_KEY, createLabelIpcClient(resultIpcClient));

  app.provide(TASK_SERVICE_KEY, createTaskIpcClient(resultIpcClient));

  app.provide(SCHEDULE_SERVICE_KEY, createScheduleIpcClient(resultIpcClient));

  app.provide(REPOSITORY_SERVICE_KEY, createRepositoryIpcClient(resultIpcClient));
  app.provide(ROUTINE_SERVICE_KEY, createRoutineIpcClient(resultIpcClient));

  app.provide(NOTIFICATION_SERVICE_KEY, createNotificationIpcClient(resultIpcClient));

  app.provide(SETTING_SERVICE_KEY, createSettingIpcClient(resultIpcClient));

  app.provide(AI_LOCAL_AGENT_KEY, createLocalAgentIpcClient(resultIpcClient));
  app.provide(AI_CLIENT_KEY, createAIIpcClient(resultIpcClient));
  app.provide(AI_AGENT_REGISTRY_KEY, createAgentRegistryIpcClient(resultIpcClient));
  app.provide(AI_AGENT_TOOLS_KEY, createAgentToolsIpcClient(resultIpcClient));
  app.provide(AI_CONFIGURATION_REVISION_KEY, ref(0));
  app.provide(AI_ASSISTANT_RUNTIME_KEY, createAssistantRuntimeIpcClient(resultIpcClient));
  app.provide(AI_RUNTIME_USAGE_KEY, createRuntimeUsageIpcClient(resultIpcClient));
  app.provide(AI_WORKFLOW_RUNTIME_KEY, createWorkflowRuntimeIpcClient(resultIpcClient));

  app.provide(DATA_PORTABILITY_SERVICE_KEY, createDataPortabilityIpcClient(resultIpcClient));

  // V2 shell capsule navigation (UI_REDESIGN_V2_PLAN §2.2 / Brief §12-4)
  app.provide(MODULE_CAPSULES_KEY, defaultModuleCapsules);
  // Residual 349: Desktop renderer advertises the 'desktop' assistant surface.
  app.provide(ASSISTANT_SURFACE_KEY, 'desktop');

  // Generic desktop bridge used by business IPC recovery and window controls.
  app.provide(DESKTOP_AUTH_API_KEY, bridge);
  app.provide(DESKTOP_BRIDGE_KEY, bridge);
  app.provide(DESKTOP_STARTUP_SERVICE_KEY, createDesktopStartupService(resultIpcClient, bridge));
  app.provide(DESKTOP_UPDATE_SERVICE_KEY, createDesktopUpdateService(resultIpcClient, bridge));
  app.provide(
    DESKTOP_SYNC_STATUS_SERVICE_KEY,
    createDesktopSyncStatusService(resultIpcClient, bridge),
  );
  const desktopAccessSnapshot = ref<DesktopAccessSnapshot | null>(initialSnapshot);
  let snapshotGeneration = 0;
  const refreshGeneration = snapshotGeneration;
  app.onUnmount(() => {
    snapshotGeneration++;
  });
  app.provide(DESKTOP_ACCESS_SNAPSHOT_KEY, desktopAccessSnapshot);
  const unlockedProfileId = computed(() => {
    const snapshot = desktopAccessSnapshot.value;
    return snapshot?.unlockState === 'UNLOCKED' ? (snapshot.profile?.profileId ?? null) : null;
  });
  app.provide(
    T3_CLIENT_KEY,
    computed(() => {
      const profileId = unlockedProfileId.value;
      return profileId
        ? createT3Client(createResultIpcClient({ bridge, timeout: 90000 }), profileId)
        : null;
    }),
  );
  app.provide(
    GOAL_DRAFT_CHECKPOINT_KEY,
    createGoalDraftCheckpointStore(() => {
      const snapshot = desktopAccessSnapshot.value;
      return snapshot?.unlockState === 'UNLOCKED' && snapshot.profile
        ? `desktop:${snapshot.profile.profileId}`
        : null;
    }),
  );
  void readDesktopAccessSnapshot(bridge, { refreshCloud: true })
    .then((snapshot) => {
      if (refreshGeneration === snapshotGeneration) desktopAccessSnapshot.value = snapshot;
    })
    .catch((error) => {
      console.warn('[Desktop] Cloud state refresh failed; local access remains available', error);
    });
  app.provide(LOGOUT_HANDLER_KEY, async () => {
    snapshotGeneration++;
    // 退出账号：主进程在同一生命周期队列里完成云端会话失效 → deactivate → 统一移除。
    // The guard for unsynced edits runs before any teardown, so a cancelled
    // confirmation leaves this workspace and its query cache untouched.
    const invokeSignOut = async (confirmPendingUploads: boolean) =>
      fromIpcResult(
        (await bridge.invoke(CloudAuthChannels.SIGN_OUT_ACCOUNT, {
          confirmPendingUploads,
        })) as IpcResult<null>,
      );
    let result = await invokeSignOut(false);
    if (!isOk(result) && result.error.code === 'PROFILE_SYNC_PENDING') {
      // Deleting a Profile with upload debt is irreversible; the main process
      // blocks until the user confirms this exact count.
      const t = getAppTWithArgs();
      const pendingCount =
        typeof result.error.context?.pendingCount === 'number'
          ? result.error.context.pendingCount
          : 0;
      const confirmed = await useConfirm({
        title: t('account.signOut.unsynced.title'),
        description: t('account.signOut.unsynced.description', {
          count: pendingCount,
        }),
        confirmText: t('account.signOut.unsynced.confirmText'),
        cancelText: t('common.cancel'),
        variant: 'destructive',
      });
      if (!confirmed) return;
      result = await invokeSignOut(true);
    }
    if (isOk(result)) {
      clearDesktopServerStateIdentity(useAccountStore().getCurrentAccountId ?? '');
      useAuthenticationStore().reset();
      const transitionResult = fromIpcResult(
        (await bridge.invoke(WindowChannels.TRANSITION_TO_PROFILE_ACCESS)) as IpcResult<null>,
      );
      if (!isOk(transitionResult)) throw new Error(getAppT()('common.operationFailed'));
      return;
    }
    // The Profile runtime is already gone; leaving the dead workspace open would
    // strand the user, so hand them back to the account chooser where the tile
    // still exists for a retry.
    if (result.error.code === 'SIGN_OUT_PARTIAL') {
      clearDesktopServerStateIdentity(useAccountStore().getCurrentAccountId ?? '');
      await bridge.invoke(WindowChannels.TRANSITION_TO_PROFILE_ACCESS);
    }
    throw new Error(getAppT()('common.operationFailed'));
  });
}
