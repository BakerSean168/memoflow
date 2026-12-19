<script setup lang="ts">
/**
 * AppShell（UI 重构 V2 壳容器）
 *
 * ChatGPT 桌面式壳的共享布局根组件（docs/UI_REDESIGN_V2_PLAN.md §1.1 / §2），
 * S1 起取代 MainLayout 成为主路由树的父组件：
 *
 *   chat  = 用户隐藏右侧面板
 *   split = AI 与右侧 Home/业务/工作流 surface 并列
 *   focus = 仅隐藏中央 AI，左侧栏保持自己的独立偏好
 *
 * 接线：
 * - <router-view>（业务子路由）在 BusinessPanel 内渲染，KeepAlive 按 Tab 保活；
 * - AI 工作区 = AIChatView 常驻实例（不经路由）。三态切换只换 CSS
 *   （order / v-show），实例永不卸载——切专注态不打断流式回复；
 * - Router ↔ Tab 双向同步走 useShellRouterSync（V2 §4）；
 * - 会话侧栏消费 AIChatView defineExpose 的会话状态（单一 chat session）；
 * - 桌面窗控走 useDesktopWindowControls（Web 端不渲染，V2 决策 #6）。
 */
import { inject as injectAIAvailability } from 'vue';
const aiControlsAvailable = injectAIAvailability('memoflow.aiControlsAvailable', true);
import { DesktopProfileImportChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_SYNC_STATUS_SERVICE_KEY } from '../../di/keys';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { storeToRefs } from 'pinia';
import { Button } from '@memoflow/ui-vue-shadcn';
import { useAppShellStore } from './useAppShellStore';
import { provideTaskNativeSurface } from './useTaskNativeSurface';
import { provideGoalNativeSurface } from './useGoalNativeSurface';
import { canLeaveBusinessSurface } from './surface-leave-protocol';
import { GoalSurfaceLeaveGuardKey, GoalSurfaceStatusSinkKey } from '@memoflow/goal-ui';
import { useNativeBusinessPanelBridge } from './useNativeBusinessPanelBridge';
import { useShellRouterSync, returnFromSettingsScene } from './useShellRouterSync';
import { isStandaloneSettingsPath } from './shell-scene';
import { useDesktopWindowControls } from '../../shared/composables/useDesktopWindowControls';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';
import { AccountProfileEditorDialog } from '@memoflow/account-ui';
import {
  ConversationSelectionKey,
  createConversationSelectionStore,
} from './conversation-selection';
import AIChatView from '@memoflow/ai-ui/views/AIChatView.vue';
import { PanelLeft, SquarePen, X } from '@lucide/vue';
import AIWorkspacePane from './AIWorkspacePane.vue';
import ShellWorkspace from './ShellWorkspace.vue';
import ConversationSidebar from './ConversationSidebar.vue';
import {
  useShellConversationSurface,
  type ShellConversationChatView,
} from './useShellConversationSurface';
import { useShellAccountSurface } from './useShellAccountSurface';
import { useShellNavigation } from './useShellNavigation';
import { DialogDraftScopeKey } from './dialog-draft-store';
import { z } from 'zod';
import { useShellScene } from './useShellScene';
import { useShellPanelResize } from './useShellPanelResize';
import { DESKTOP_BRIDGE_KEY, PROFILE_EDITOR_INTENT_KEY } from '../../di/keys';
const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const store = useAppShellStore();
const { tabs, activeTabId, keepAliveInclude, layout, panelWidth, rightPanelOpen, panelSurface } =
  storeToRefs(store);

provide(DialogDraftScopeKey, activeTabId);

const sync = useShellRouterSync();
// Vue's inject() cannot read a provide() created in the same component.
// Pass the shell-owned native surface directly to its IPC bridge.
const goalNativeSurface = provideGoalNativeSurface();
provide(GoalSurfaceStatusSinkKey, {
  setSurfaceStatus: (status) => store.setSurfaceStatus(status),
});
provide(GoalSurfaceLeaveGuardKey, (t, to) => canLeaveBusinessSurface(t, to));
provideTaskNativeSurface();
useNativeBusinessPanelBridge(goalNativeSurface);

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
// ── AI 常驻层（单实例；会话侧栏数据经 defineExpose 上浮） ──
provide(ConversationSelectionKey, createConversationSelectionStore());
const aiRef = ref<InstanceType<typeof AIChatView> | null>(null);
const overlaySidebarOpen = ref(false);
function closeOverlaySidebar() {
  overlaySidebarOpen.value = false;
}
const aiWorkspaceRef = ref<InstanceType<typeof AIWorkspacePane> | null>(null);
async function handleShellSidebarToggle() {
  if (shellState.value === 'focus') await sync.closePanel();
  if (shellState.value === 'focus') return;
  await nextTick();
  aiWorkspaceRef.value?.toggle();
}

// ── 会话面（投影 / 动作在 useShellConversationSurface，数据经 defineExpose 上浮） ──
const {
  conversationStatuses,
  conversationGroups,
  archivedConversations,
  activeConversationId,
  selectConversation: handleSelectConversation,
  newConversation: handleNewConversation,
  archiveConversation: handleArchiveConversation,
  restoreConversation: handleRestoreConversation,
  bulkConversationAction: handleBulkConversationAction,
  changeArchivePage: handleChangeArchivePage,
  deleteConversation: handleDeleteConversation,
} = useShellConversationSurface({
  chatView: computed(() => aiRef.value as ShellConversationChatView | null),
  closeOverlaySidebar,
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
  closeOverlaySidebar,
  onOpenCloudConnection: (intent) => {
    cloudConnectionIntent.value = intent;
    cloudConnectionOpen.value = true;
  },
});
/** 壳内 provide：侧栏账户菜单与后续个人资料对话框都读这一份 intent。 */
provide(PROFILE_EDITOR_INTENT_KEY, profileEditorIntent);
const desktopBridge = inject(DESKTOP_BRIDGE_KEY, null);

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

/**
 * 退出专注模式即回到普通布局：对话页重新挂载自己的 composer，这里请它
 * 在输入框落地后接管焦点，用户不必再点一下（Issue #951）。
 *
 * 弹窗（设置等）打开时焦点属于弹窗：窗口跨过 focus 阈值再恢复分栏只是
 * 几何变化，不能把焦点从用户正在操作的弹窗控件抢到弹窗后的输入框（#958）。
 */
watch(layout, (next, previous) => {
  if (previous !== 'focus' || next === 'focus') return;
  const active = typeof document === 'undefined' ? null : document.activeElement;
  if (active instanceof Element && active.closest('[role="dialog"], [role="alertdialog"]')) return;
  aiRef.value?.requestComposerFocus();
});

watch(rightPanelOpen, (open) => {
  // Reopening the business panel must immediately re-apply viewport constraints.
  if (open) onViewportGeometryChange();
});

// ── 业务工作区入口 / 面板动作（导航细节在 useShellRouterSync） ──
/**
 * Settings entry points open the shell dialog instead of navigating to `/settings`.
 * In-app entry points leave the route untouched, so closing the dialog returns to
 * the exact workspace state (tabs, drafts, chat streaming) that was visible before.
 * A `/settings` deep link (typed URL, reload, or an in-app link) renders the same
 * workspace and opens the same dialog: the URL stays on the deep link while the
 * dialog is open, and closing it replaces the address with the underlying view.
 */
const settingsDialogOpen = ref(false);
const settingsDialogTab = ref<string>();
/** Bumped on every open so the dialog always mounts a fresh settings view. */
const settingsDialogSession = ref(0);

/** Read `?tab=` from an in-app settings path (`/settings?tab=updates`). */
function parseSettingsTab(path: string): string | undefined {
  const query = path.split('?')[1]?.split('#')[0] ?? '';
  return new URLSearchParams(query).get('tab') ?? undefined;
}

function openSettings(path = '/settings') {
  closeOverlaySidebar();
  settingsDialogTab.value = parseSettingsTab(path);
  settingsDialogSession.value += 1;
  settingsDialogOpen.value = true;
}

/**
 * Route-driven entry: a settings URL never owns a full-page scene. It opens the
 * dialog on top of the workspace and keeps the URL for reload/deep-link fidelity;
 * the tab comes from the same `?tab=` contract the embedded settings view consumes.
 */
watch(
  () => route.fullPath,
  (fullPath, previousFullPath) => {
    if (isStandaloneSettingsPath(route.path)) {
      closeOverlaySidebar();
      settingsDialogTab.value = parseSettingsTab(fullPath);
      settingsDialogSession.value += 1;
      settingsDialogOpen.value = true;
      return;
    }
    if (previousFullPath && isStandaloneSettingsPath(previousFullPath)) {
      settingsDialogOpen.value = false;
    }
  },
  { immediate: true },
);

/**
 * Closing the dialog is local state for in-app entries. When the address is still
 * a settings deep link, the same close also replaces it with the workspace view
 * captured on entry (active tab or Home), so no dead settings route is left behind.
 */
function closeSettingsDialog(): void {
  if (!settingsDialogOpen.value) return;
  settingsDialogOpen.value = false;
  if (!isStandaloneSettingsPath(route.path)) return;
  void returnFromSettingsScene(router, store, route.fullPath);
}

function openUpdateSettings() {
  openSettings('/settings?tab=updates');
}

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
  shellState,
  aiWorkspaceRef,
  conversation: { newConversation: handleNewConversation },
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
    :ai-controls-available="aiControlsAvailable"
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
    :on-toggle-sidebar="handleShellSidebarToggle"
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
    <template #ai-column>
      <AIWorkspacePane
        v-if="aiControlsAvailable"
        class="min-w-80"
        ref="aiWorkspaceRef"
        v-model:open="overlaySidebarOpen"
      >
        <template #navigation="{ overlay, close }">
          <ConversationSidebar
            v-if="aiControlsAvailable"
            class="h-full w-full"
            :groups="conversationGroups"
            :archived-conversations="archivedConversations"
            :archive-page="aiRef?.archivePage"
            :archive-search-title="aiRef?.archiveSearch?.archiveSearchTitle.value"
            :archive-search-loading="aiRef?.archiveSearch?.archiveSearchLoading.value"
            :archive-search-failed="aiRef?.archiveSearch?.archiveSearchFailed.value"
            :archive-search-has-more="aiRef?.archiveSearch?.archiveSearchHasMore.value"
            @archive-search="(value) => aiRef?.archiveSearch?.setArchiveSearchTitle(value)"
            :archive-search-page="aiRef?.archiveSearch?.archiveSearchPage.value"
            @change-archive-search-page="
              (direction) => aiRef?.archiveSearch?.changeArchiveSearchPage(direction)
            "
            @retry-archive-search="() => aiRef?.archiveSearch?.loadArchiveSearch()"
            :archive-has-more="aiRef?.archiveHasMore"
            @restore-conversation="handleRestoreConversation"
            @change-archive-page="handleChangeArchivePage"
            @rename-conversation="(id, name) => aiRef?.renameConversation(id, name)"
            @regenerate-title="(id) => aiRef?.regenerateConversationTitle(id)"
            :title-busy="aiRef?.titleBusy"
            :bulk-action="handleBulkConversationAction"
            @archive-conversation="handleArchiveConversation"
            @refresh-conversations="aiRef?.loadConversationList()"
            :conversation-statuses="conversationStatuses"
            :active-profile-id="desktopAccess?.profile?.profileId"
            :active-conversation-id="activeConversationId"
            :loading="Boolean(aiRef?.conversationListLoading)"
            :is-desktop="isDesktop"
            @new-conversation="handleNewConversation"
            @select-conversation="handleSelectConversation"
            @delete-conversation="handleDeleteConversation"
          >
            <template v-if="overlay" #toolbar-end>
              <Button
                variant="ghost"
                size="icon"
                type="button"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                :aria-label="t('common.close')"
                @click="close"
              >
                <X class="h-4 w-4" />
              </Button>
            </template>
          </ConversationSidebar>
        </template>
        <template #default="{ docked }">
          <AIChatView
            ref="aiRef"
            class="min-h-0 w-full flex-1"
            hide-conversation-sidebar
            :composer-visible="shellState !== 'focus'"
          >
            <template #header-start>
              <Button
                variant="ghost"
                size="icon"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-muted"
                :aria-label="t('shell.conversation.navigation')"
                data-testid="shell-sidebar-toggle"
                @click="handleShellSidebarToggle"
              >
                <PanelLeft class="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                v-if="!docked"
                data-testid="chat-new-conversation"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-muted"
                :aria-label="t('aiAssistant.dialogs.chat.newConversation')"
                @click="handleNewConversation"
              >
                <SquarePen class="h-4 w-4" />
              </Button>
              <span v-if="!docked" class="mx-1 h-4 w-px shrink-0 bg-border" aria-hidden="true" />
            </template>
          </AIChatView>
        </template>
      </AIWorkspacePane>
      <AIChatView v-else />
    </template>
    <template #profile-editor-dialog>
      <AccountProfileEditorDialog v-model:open="profileEditorOpen" />
    </template>
  </ShellWorkspace>
</template>
