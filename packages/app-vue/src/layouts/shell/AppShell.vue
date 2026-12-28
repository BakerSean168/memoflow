<script setup lang="ts">
import { useT3References } from './useT3References';
import { WEB_PANEL_HOST_KEY, useWebPanelHost } from './useWebPanelHost';
import T3Surface from './T3Surface.vue';
import { DesktopProfileImportChannels, WindowChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_SYNC_STATUS_SERVICE_KEY } from '../../di/keys';
import { computed, inject, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';

import { storeToRefs } from 'pinia';

import { useAppShellStore } from './useAppShellStore';
import { provideTaskNativeSurface } from './useTaskNativeSurface';
import { provideGoalNativeSurface } from './useGoalNativeSurface';
import { canLeaveBusinessSurface } from './surface-leave-protocol';
import { GoalSurfaceLeaveGuardKey, GoalSurfaceStatusSinkKey } from '@memoflow/goal-ui';
import { useNativeBusinessPanelBridge } from './useNativeBusinessPanelBridge';
import { useShellRouterSync } from './useShellRouterSync';
import { useDesktopWindowControls } from '../../shared/composables/useDesktopWindowControls';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';
import { AccountProfileEditorDialog } from '@memoflow/account-ui';
import ShellWorkspace from './ShellWorkspace.vue';
import { useShellAccountSurface } from './useShellAccountSurface';
import { useShellNavigation } from './useShellNavigation';
import { useShellSettingsSurface } from './useShellSettingsSurface';
import { DialogDraftScopeKey } from './dialog-draft-store';
import { z } from 'zod';
import { usePresentationPreferenceStore } from '@memoflow/setting-ui';
import { useShellScene } from './useShellScene';
import { useShellPanelResize } from './useShellPanelResize';
import { DESKTOP_BRIDGE_KEY, PROFILE_EDITOR_INTENT_KEY } from '../../di/keys';

const store = useAppShellStore();
const presentation = usePresentationPreferenceStore();
const hasT3Host = inject('memoflow.t3Views', false) && inject('memoflow.aiControlsAvailable', true);

const {
  tabs,
  activeTabId,
  keepAliveInclude,
  layout: storedLayout,
  panelWidth,
  rightPanelOpen: storedPanelOpen,
  panelSurface,
} = storeToRefs(store);

const layout = computed(() => (hasT3Host ? storedLayout.value : ('focus' as const)));
const t3Language = computed(
  () => (presentation.resolvedLocale.startsWith('zh') ? 'zh' : 'en') as 'zh' | 'en',
);
const rightPanelOpen = computed(() => !hasT3Host || storedPanelOpen.value);

provide(DialogDraftScopeKey, activeTabId);

const sync = useShellRouterSync();
if (hasT3Host) useT3References(sync);
// Vue's inject() cannot read a provide() created in the same component.
// Pass the shell-owned native surface directly to its IPC bridge.
const goalNativeSurface = provideGoalNativeSurface();
provide(GoalSurfaceStatusSinkKey, {
  setSurfaceStatus: (status) => store.setSurfaceStatus(status),
});
provide(GoalSurfaceLeaveGuardKey, (t, to) => canLeaveBusinessSurface(t, to));
provideTaskNativeSurface();
useNativeBusinessPanelBridge(goalNativeSurface);
provide(WEB_PANEL_HOST_KEY, useWebPanelHost());

// ── 宿主环境（沿 isDesktopEnvironment 分支模式，V2 决策 #6） ──
// Residual 913: detect via hasDesktopAuthApi (no electronAPI unknown cast dual).
const isDesktop = typeof window !== 'undefined' && hasDesktopAuthApi(window);
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

const { shellState, effectiveViewportWidth, workspaceChromeStyle } = useShellScene({
  layout,
  rightPanelOpen,
});

const {
  isPanelResizing,
  showPanel,
  effectivePanelWidth,
  viewportFocusForced,
  onViewportGeometryChange,
  startPanelResize,
  resetPanelWidth,
  resizePanelBy,
  disposeResizeHandlers,
} = useShellPanelResize({
  store,
  sync,
  layout,
  rightPanelOpen,
  panelWidth,
  effectiveViewportWidth,
});
/**
 * 面板内的专注开关：视口强制的 focus 由面板改发 collapse-panel（#965），
 * 这里只处理几何允许时真正的 focus ⇄ split 切换。
 */
function handleToggleWorkspaceFocus(): void {
  store.toggleFocus();
  // 用户偏好与 viewport 临时约束分开；窄屏仍需满足几何下限。
  onViewportGeometryChange();
}

// ── 用户 / 账户入口（顶部账户菜单，§9；投影/动作在 useShellAccountSurface） ──
const cloudConnectionOpen = ref(false);
const cloudConnectionIntent = ref<'add_account' | 'reauthenticate'>('add_account');
function reauthenticateCloud(): void {
  cloudConnectionIntent.value = 'reauthenticate';
  cloudConnectionOpen.value = true;
}
const {
  desktopAccess,
  desktopProfiles,
  userName,
  accountEmail,
  shellIdentityKind,
  shellCloudConnected,
  needsEmailVerification,
  syncIndicatorVisible,
  cloudSyncPending,
  cloudAlignedAt,
  profileEditorIntent,
  profileEditorOpen,
  refreshProfiles,
  switchProfile,
  refreshAccountAvatar,
  dismissCloudAlignment,
  openCloudConnection,
  addMenuAccount,
  handleLogout,
  goVerifyEmail,
} = useShellAccountSurface({
  isDesktop,

  onOpenCloudConnection: (intent) => {
    cloudConnectionIntent.value = intent;
    cloudConnectionOpen.value = true;
  },
});
/** 壳内 provide：侧栏账户菜单与后续个人资料对话框都读这一份 intent。 */
provide(PROFILE_EDITOR_INTENT_KEY, profileEditorIntent);
const desktopBridge = inject(DESKTOP_BRIDGE_KEY, null);
// Main may release the hidden main window only after the shell reports a clean
// business surface; dirty/busy forms keep the renderer alive.
watch(
  () => store.surfaceStatus,
  (status) => {
    if (!isDesktop || !desktopBridge) return;
    void desktopBridge
      .invoke(WindowChannels.SHELL_SLEEP_READINESS, status === 'clean')
      .catch(() => {});
  },
  { immediate: true },
);

const profileImportOpen = ref(false);
const profileImportSource = ref<string>();
const desktopSyncStatus = inject(DESKTOP_SYNC_STATUS_SERVICE_KEY, null);
let invitationInFlight: string | undefined;
let retryInvitation = false;
async function checkProfileImportInvitation(profileId = desktopAccess.value?.profile?.profileId) {
  if (!profileId || !desktopBridge || desktopAccess.value?.profile?.profileKind !== 'registered')
    return;
  if (invitationInFlight === profileId) {
    retryInvitation = true;
    return;
  }
  invitationInFlight = profileId;
  try {
    const result = z
      .object({
        ok: z.boolean(),
        data: z.object({ sourceProfileId: z.string().nullable() }).nullable().optional(),
      })
      .parse(
        await desktopBridge.invoke(DesktopProfileImportChannels.CONSUME_PROMPT, {
          targetProfileId: profileId,
        }),
      );
    if (result.ok && result.data && desktopAccess.value?.profile?.profileId === profileId) {
      profileImportSource.value = result.data.sourceProfileId ?? undefined;
      profileImportOpen.value = true;
    }
  } catch {
    /* Optional invitation does not interrupt the signed-in workspace. */
  } finally {
    if (invitationInFlight === profileId) {
      invitationInFlight = undefined;
      if (retryInvitation) {
        retryInvitation = false;
        void checkProfileImportInvitation();
      }
    }
  }
}
watch(
  () => desktopAccess.value?.profile?.profileId,
  (profileId) => void checkProfileImportInvitation(profileId),
  { immediate: true },
);
let stopImportInvitation: (() => void) | undefined;
onMounted(() => {
  if (desktopBridge) void refreshProfiles();
  stopImportInvitation = desktopSyncStatus?.subscribe(({ business }) => {
    if (business.hasSynced && !business.pending && business.upload.pendingCount === 0)
      void checkProfileImportInvitation();
  });
});
onBeforeUnmount(() => stopImportInvitation?.());

// ── 桌面窗控（既有 IPC 通道，V2 §9；Web 分支不渲染按钮） ──
const windowControls = useDesktopWindowControls();

onMounted(() => {
  if (isDesktop) windowControls.startListening();
});

onBeforeUnmount(() => {
  if (isDesktop) windowControls.stopListening();
});

// ── 拖拽调宽（侧栏 / 面板），状态回写 store ──
onBeforeUnmount(disposeResizeHandlers);

onMounted(() => {
  onViewportGeometryChange();
  window.addEventListener('resize', onViewportGeometryChange);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', onViewportGeometryChange);
});

watch(rightPanelOpen, (open) => {
  // Reopening the business panel must immediately re-apply viewport constraints.
  if (open) onViewportGeometryChange();
});

// ── 业务工作区入口 / 面板动作（导航细节在 useShellRouterSync） ──
// ── Settings 面（弹窗/深链/关闭回焦协调在 useShellSettingsSurface） ──
const {
  settingsDialogOpen,
  settingsDialogTab,
  settingsDialogSession,
  openSettings,
  openUpdateSettings,
  closeSettingsDialog,
} = useShellSettingsSurface({ store });

// ── 导航面（胶囊投影 / 模块与预览跳转 / Tab 动作 / 快捷入口在 useShellNavigation） ──
const {
  headerCapsules,
  renderedTabId,
  openHeaderModule,
  openHeaderGoalPreview,
  openHeaderTaskPreview,
  openHeaderRoutinePreview,
  openHeaderNotePreview,
  openHeaderScheduleItem,
  openHeaderNotificationDestination,
  openPanelRoute,
  goBack,
  goForward,
  activateTab,
  closeTab,
  closeAllTabs,
  closeOtherTabs,
  goHome,
  installShortcuts,
} = useShellNavigation({
  store,
  sync,
  hasT3Host,
  openSettings,
});
// 快捷入口命令与既有语义一致：setup 尾部同步注册，卸载释放；register 不读
// 命令集合，故路由 preview watch 位于最后与旧实现等价。
const stopShortcuts = installShortcuts();
onBeforeUnmount(() => stopShortcuts());
</script>

<template>
  <ShellWorkspace
    :shell-state="shellState"
    :workspace-chrome-style="workspaceChromeStyle"
    :ai-controls-available="hasT3Host"
    :right-panel-open="rightPanelOpen"
    :is-desktop="isDesktop"
    :is-mac="isMac"
    :window-controls="windowControls"
    :header-capsules="headerCapsules"
    :desktop-access="desktopAccess"
    :sync-indicator-visible="syncIndicatorVisible"
    :cloud-sync-pending="cloudSyncPending"
    :cloud-aligned-at="cloudAlignedAt"
    :desktop-profiles="desktopProfiles"
    :user-name="userName"
    :account-email="accountEmail"
    :shell-identity-kind="shellIdentityKind"
    :shell-cloud-connected="shellCloudConnected"
    :needs-email-verification="needsEmailVerification"
    :on-go-verify-email="goVerifyEmail"
    :on-toggle-right-panel="() => void sync.togglePanel()"
    :on-go-back="goBack"
    :on-go-forward="goForward"
    :on-open-module="openHeaderModule"
    :on-open-goal-preview="openHeaderGoalPreview"
    :on-open-task-preview="openHeaderTaskPreview"
    :on-open-routine-preview="openHeaderRoutinePreview"
    :on-open-note-preview="openHeaderNotePreview"
    :on-open-schedule-item="openHeaderScheduleItem"
    :on-open-notification-destination="openHeaderNotificationDestination"
    :on-open-update-settings="openUpdateSettings"
    :on-request-avatar-refresh="() => void refreshAccountAvatar()"
    :on-dismiss-avatar-alignment="dismissCloudAlignment"
    :on-open-cloud-connection="openCloudConnection"
    :on-reauthenticate-cloud="reauthenticateCloud"
    :on-open-settings="() => openSettings()"
    :on-add-account="addMenuAccount"
    :on-switch-profile="switchProfile"
    :on-refresh-profiles="refreshProfiles"
    :on-logout="() => void handleLogout()"
    :tabs="tabs"
    :rendered-tab-id="renderedTabId ?? null"
    :active-tab-id="activeTabId"
    :keep-alive-include="keepAliveInclude"
    :layout="layout"
    :panel-surface="panelSurface"
    :viewport-focus-forced="viewportFocusForced"
    :show-panel="showPanel"
    :is-panel-resizing="isPanelResizing"
    :effective-panel-width="effectivePanelWidth()"
    :on-activate-tab="activateTab"
    :on-close-tab="closeTab"
    :on-close-all-tabs="closeAllTabs"
    :on-close-other-tabs="closeOtherTabs"
    :on-go-home="goHome"
    :on-toggle-focus="handleToggleWorkspaceFocus"
    :on-collapse-panel="() => void sync.closePanel()"
    :on-open-panel-route="openPanelRoute"
    :on-start-panel-resize="startPanelResize"
    :on-reset-panel-width="resetPanelWidth"
    :on-resize-panel-by="resizePanelBy"
    :settings-dialog-open="settingsDialogOpen"
    :settings-dialog-tab="settingsDialogTab"
    :settings-dialog-session="settingsDialogSession"
    :on-close-settings-dialog="closeSettingsDialog"
    :profile-import-open="profileImportOpen"
    :profile-import-source="profileImportSource"
    :on-update-profile-import-open="(open: boolean) => (profileImportOpen = open)"
    :cloud-connection-open="cloudConnectionOpen"
    :cloud-connection-intent="cloudConnectionIntent"
    :on-update-cloud-connection-open="(open: boolean) => (cloudConnectionOpen = open)"
  >
    <template #ai-column
      ><T3Surface
        surface="chat"
        :language="t3Language"
        :hidden="shellState === 'focus' || settingsDialogOpen"
    /></template>
    <template #profile-editor-dialog>
      <AccountProfileEditorDialog v-model:open="profileEditorOpen" />
    </template>
  </ShellWorkspace>
</template>
