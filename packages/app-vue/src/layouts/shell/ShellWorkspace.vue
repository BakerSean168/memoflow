<script setup lang="ts">
/**
 * AppShell workspace frame（#1677 AppShell-1 shell-workspace-frame）
 *
 * 纯结构拆分：承 AppShell 工作区模板区段（WindowHeader、AI 区域、BusinessPanel、
 * Settings Dialog 与三个账户/云端 Dialog）及对应 CSS。状态、事件与 KeepAlive
 * 缓存仍由 AppShell 持有；`ai-column` 具名插槽只做透传（AIChatView 实例 ref
 * 留在 AppShell 作用域）。DOM 结构、类名与视觉与拆分前逐节点一致。
 */
import {
  cloneVNode,
  defineComponent,
  provide,
  watch,
  type Component,
  type PropType,
  type VNode,
} from 'vue';
import { useI18n } from 'vue-i18n';
import { Button, Dialog, MotionConfig } from '@memoflow/ui-vue-shadcn';
import type {
  ProfileSummary,
  DesktopAccessSnapshot,
} from '@memoflow/desktop-contracts';
import type { WindowControlsState } from '../../shared/composables/useDesktopWindowControls';
import type { CalendarEventItem } from '@memoflow/schedule-ui';
import { Settings, X } from '@lucide/vue';
import type { BusinessTab, ShellLayout, ShellModule } from './useAppShellStore';
import { MAX_BUSINESS_TABS } from './useAppShellStore';
import { isStandaloneSettingsPath } from './shell-scene';
import { BUSINESS_HARD_MIN } from './panel-geometry';
import type { WindowHeaderCapsule } from './window-header-capsule';
import WindowHeader from './WindowHeader.vue';
import DesktopUpdateShellIndicator from './DesktopUpdateShellIndicator.vue';
import SyncStatusIndicator from './SyncStatusIndicator.vue';
import ShellAccountMenu from './ShellAccountMenu.vue';
import GoalCapsulePreview from './previews/GoalCapsulePreview.vue';
import TaskCapsulePreview from './previews/TaskCapsulePreview.vue';
import RoutineCapsulePreview from '@memoflow/routine-ui/components/RoutineCapsulePreview';
import NoteCapsulePreview from './previews/NoteCapsulePreview.vue';
import ScheduleCapsulePreview from './previews/ScheduleCapsulePreview.vue';
import { NotificationCapsulePreview } from '@memoflow/notification-ui';
import BusinessPanel from './BusinessPanel.vue';
import TodayOverviewPanel from './TodayOverviewPanel.vue';
import PanelErrorBoundary from './PanelErrorBoundary.vue';
import ProductDialogShell from '../../shared/components/ProductDialogShell.vue';
import { UserSettingsView } from '@memoflow/setting-ui';
import ProfileImportDialog from './ProfileImportDialog.vue';
import CloudConnectionDialog from './CloudConnectionDialog.vue';
import { BusinessTabIdKey } from './useTabTitle';
import { resolvePanelRouteIdentity } from './panel-cache-key';

const props = defineProps<{
  shellState: 'chat' | 'split' | 'focus';
  workspaceChromeStyle: Record<string, string>;
  aiControlsAvailable: boolean;
  rightPanelOpen: boolean;
  isDesktop: boolean;
  isMac: boolean;
  windowControls: {
    windowControlsState: WindowControlsState;
    minimizeWindow: () => void;
    toggleMaximize: () => void;
    closeWindow: () => void;
  };
  headerCapsules: WindowHeaderCapsule[];
  desktopAccess: DesktopAccessSnapshot | null;
  syncIndicatorVisible: boolean;
  cloudSyncPending: boolean;
  cloudAlignedAt: number | null | undefined;
  desktopProfiles: ProfileSummary[];
  userName: string | undefined;
  accountEmail: string | null;
  shellIdentityKind: 'local' | 'registered-local' | 'cloud';
  shellCloudConnected: boolean;
  needsEmailVerification: boolean;
  onGoVerifyEmail: () => void;
  // ── 顶部窗口栏 / 账户动作 ──
  onToggleSidebar: () => void;
  onToggleRightPanel: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onOpenModule: (payload: { id: string; route: string }) => void;
  onOpenGoalPreview: (closePreview: () => void, goalId: string) => void;
  onOpenTaskPreview: (closePreview: () => void, taskId: string) => void;
  onOpenRoutinePreview: (closePreview: () => void, routineId: string) => void;
  onOpenNotePreview: (closePreview: () => void, noteId: string) => void;
  onOpenScheduleItem: (closePreview: () => void, event: CalendarEventItem) => void;
  onOpenNotificationDestination: (
    closePreview: () => void,
    destination: { path: string; query?: Record<string, string> },
  ) => void;
  onOpenUpdateSettings: () => void;
  onRequestAvatarRefresh: () => void;
  onDismissAvatarAlignment: () => void;
  onOpenCloudConnection: () => void;
  onOpenSettings: () => void;
  onAddAccount: () => void;
  onSwitchProfile: (profileId: string) => void;
  onRefreshProfiles: () => void;
  onLogout: () => void;
  // ── 业务面板状态与事件 ──
  tabs: BusinessTab[];
  renderedTabId: string | null;
  activeTabId: string | null;
  keepAliveInclude: string[];
  layout: ShellLayout;
  panelSurface: 'home' | 'business';
  viewportFocusForced: boolean;
  showPanel: boolean;
  isPanelResizing: boolean;
  effectivePanelWidth: number;
  onActivateTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseAllTabs: () => void;
  onCloseOtherTabs: (id: string) => void;
  onGoHome: () => void;
  onToggleFocus: () => void;
  onCollapsePanel: () => void;
  onOpenPanelRoute: (module: ShellModule, path: string) => void;
  onStartPanelResize: (event: PointerEvent) => void;
  onResetPanelWidth: () => void;
  onResizePanelBy: (delta: number) => void;
  // ── Settings Dialog 与三个账户/云端 Dialog ──
  settingsDialogOpen: boolean;
  settingsDialogTab: string | undefined;
  settingsDialogSession: number;
  onCloseSettingsDialog: () => void;
  profileImportOpen: boolean;
  profileImportSource: string | undefined;
  onUpdateProfileImportOpen: (open: boolean) => void;
  cloudConnectionOpen: boolean;
  cloudConnectionIntent: 'add_account' | 'reauthenticate';
  onUpdateCloudConnectionOpen: (open: boolean) => void;
}>();

defineSlots<{
  /** AppShell 作用域内的 AI 列：含 AIChatView ref、ConversationSidebar 与对话动作。 */
  'ai-column': () => unknown;
  /** AppShell 作用域内的账户个人资料编辑弹窗。 */
  'profile-editor-dialog': () => unknown;
}>();

const { t } = useI18n();

/** 每个业务 Tab 一个 KeepAlive 作用域：经 BusinessTabIdKey 提供当前 Tab id。 */
const tabScopes = new Map<string, Component>();
watch(
  () => props.keepAliveInclude,
  (ids) => {
    for (const id of tabScopes.keys()) if (!ids.includes(id)) tabScopes.delete(id);
  },
);
function tabScope(id: string): Component {
  let scope = tabScopes.get(id);
  if (!scope) {
    scope = defineComponent({
      name: id,
      props: {
        view: { type: Object as PropType<VNode>, required: true },
        viewKey: { type: String, required: true },
      },
      setup(props) {
        provide(BusinessTabIdKey, id);
        // Cached views keep the last rendered route VNode and its key. Do not
        // close over the global route in a slot invoked by an inactive scope.
        return () => cloneVNode(props.view, { key: props.viewKey });
      },
    });
    tabScopes.set(id, scope);
  }
  return scope;
}
</script>

<template>
  <MotionConfig reduced-motion="user">
    <div
      class="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
      data-testid="app-shell"
      :data-shell-state="shellState"
    >
      <div
        v-if="needsEmailVerification"
        data-testid="unverified-email-banner"
        class="flex items-center justify-between gap-3 border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm text-warning"
        role="status"
      >
        <span>{{ t('shell.auth.unverifiedBanner') }}</span>
        <Button
          type="button"
          size="sm"
          class="h-auto rounded-md bg-warning/10 px-3 py-1 text-xs font-medium text-warning hover:bg-warning/20"
          data-testid="unverified-email-banner-action"
          @click="onGoVerifyEmail"
        >
          {{ t('shell.auth.unverifiedAction') }}
        </Button>
      </div>

      <!-- 顶部窗口栏：工作区 launcher + 日程入口 + 窗控 -->
      <WindowHeader
        mode="workspace"
        :right-panel-open="rightPanelOpen"
        :is-desktop="isDesktop"
        :is-mac="isMac"
        :window-controls="windowControls.windowControlsState"
        :capsules="headerCapsules"
        @toggle-sidebar="onToggleSidebar"
        @toggle-right-panel="onToggleRightPanel"
        @go-back="onGoBack"
        @go-forward="onGoForward"
        @open-module="onOpenModule"
        @window-minimize="windowControls.minimizeWindow()"
        @window-toggle-maximize="windowControls.toggleMaximize()"
        @window-close="windowControls.closeWindow()"
      >
        <template #status-actions>
          <DesktopUpdateShellIndicator @open-updates="onOpenUpdateSettings" />
          <SyncStatusIndicator
            :cloud-account-bound="syncIndicatorVisible"
            :cloud-state="desktopAccess?.cloudState"
            :avatar-pending="cloudSyncPending"
            :avatar-aligned-at="cloudAlignedAt"
            @request-avatar-refresh="onRequestAvatarRefresh"
            @dismiss-avatar-alignment="onDismissAvatarAlignment"
            @connect-cloud="onOpenCloudConnection"
          />
          <Button
            variant="ghost"
            size="icon"
            class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            :aria-label="t('shell.account.settings')"
            :title="t('shell.account.settings')"
            data-testid="shell-open-settings"
            @click="onOpenSettings"
          >
            <Settings class="h-4 w-4" />
          </Button>
          <ShellAccountMenu
            :is-desktop="isDesktop"
            :profiles="desktopProfiles"
            :active-profile-id="desktopAccess?.profile?.profileId"
            :user-name="userName"
            :account-email="accountEmail"
            :identity-kind="shellIdentityKind"
            :cloud-connected="shellCloudConnected"
            :cloud-state="desktopAccess?.cloudState"
            @open-cloud-connection="onOpenCloudConnection"
            @add-account="onAddAccount"
            @switch-profile="onSwitchProfile"
            @refresh-profiles="onRefreshProfiles"
            @logout="onLogout"
          />
        </template>
        <template #capsule-preview-goal="{ closePreview }">
          <GoalCapsulePreview @select="onOpenGoalPreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-task="{ closePreview }">
          <TaskCapsulePreview @select="onOpenTaskPreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-routine="{ closePreview }">
          <RoutineCapsulePreview @select="onOpenRoutinePreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-note="{ closePreview }">
          <NoteCapsulePreview @select="onOpenNotePreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-schedule="{ closePreview }">
          <ScheduleCapsulePreview @select="onOpenScheduleItem(closePreview, $event)" />
        </template>
        <template #capsule-preview-notification="{ closePreview }">
          <NotificationCapsulePreview
            @navigate="onOpenNotificationDestination(closePreview, $event)"
          />
        </template>
      </WindowHeader>

      <!-- 主工作区（STATE A/B/C）：Hybrid Workspace。
         Sidebar 属于 Shell；Chat + Business 共享一个圆角 content well，
         圆角只表达主工作台层级，内部面板用 divider 分区。 -->
      <div
        class="workspace-stage relative flex min-h-0 flex-1 overflow-hidden"
        :style="workspaceChromeStyle"
        data-testid="shell-workspace-stage"
      >
        <!-- 中央区：AI 常驻层 + 业务面板。
           三态只换 flex / 显隐，AI 实例永不卸载（流式不中断）；专注布局隐藏
           整个对话列，composer 随对话页一起离开（Issue #951）。 -->
        <div
          data-testid="shell-workspace-main"
          class="workspace-content-well relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
          :class="!aiControlsAvailable && shellState === 'focus' ? 'flex-col' : 'flex-row'"
        >
          <!-- AI 工作区（A/B 满列；C 隐藏对话但实例保活，Web 不可用提示仍可见） -->
          <div
            data-testid="shell-ai-column"
            class="workspace-primary-surface order-1 flex min-h-0 min-w-0 flex-col overflow-hidden"
            :aria-hidden="aiControlsAvailable && shellState === 'focus' ? true : undefined"
            :data-shell-hidden="aiControlsAvailable && shellState === 'focus' ? 'true' : undefined"
            :inert="aiControlsAvailable && shellState === 'focus'"
            :class="!aiControlsAvailable && shellState === 'focus' ? 'shrink-0' : 'flex-1'"
          >
            <slot name="ai-column" />
          </div>

          <!-- 右侧面板 DOM 常驻；Toggle 只显隐，Tab、草稿和工作流上下文继续保活。 -->
          <div
            class="workspace-business-host relative order-2 flex min-h-0 min-w-0 shrink-0 flex-col"
            :inert="!showPanel"
            data-testid="shell-business-pane-host"
            :aria-hidden="showPanel ? undefined : 'true'"
            :data-shell-hidden="showPanel ? undefined : 'true'"
            :class="{
              'workspace-business-host--resizing': isPanelResizing,
              'flex-1': !aiControlsAvailable && shellState === 'focus',
            }"
            :style="{
              width:
                shellState === 'focus' ? '100%' : showPanel ? effectivePanelWidth + 'px' : '0px',
            }"
          >
            <div
              class="workspace-business-surface h-full min-h-0 w-full overflow-hidden"
              data-testid="shell-business-pane"
            >
              <BusinessPanel
                :tabs="tabs"
                :active-tab-id="renderedTabId"
                :layout="layout"
                :panel-surface="panelSurface"
                :focus-exit-collapses-panel="viewportFocusForced"
                @activate-tab="onActivateTab"
                @close-tab="onCloseTab"
                @close-all-tabs="onCloseAllTabs"
                @close-other-tabs="onCloseOtherTabs"
                @show-home="onGoHome"
                @toggle-focus="onToggleFocus"
                @collapse-panel="onCollapsePanel"
              >
                <template #home>
                  <TodayOverviewPanel
                    :active="showPanel && panelSurface === 'home'"
                    @open-route="onOpenPanelRoute"
                  />
                </template>

                <PanelErrorBoundary :reset-key="activeTabId">
                  <router-view v-slot="{ Component }">
                    <KeepAlive :max="MAX_BUSINESS_TABS" :include="keepAliveInclude">
                      <component
                        :is="tabScope(renderedTabId)"
                        v-if="Component && renderedTabId"
                        :key="renderedTabId"
                        :view="Component"
                        :view-key="resolvePanelRouteIdentity($route.matched, $route.fullPath)"
                      />
                    </KeepAlive>
                    <component
                      :is="Component"
                      v-if="Component && !renderedTabId && !isStandaloneSettingsPath($route.path)"
                      :key="$route.fullPath"
                    />
                  </router-view>
                </PanelErrorBoundary>
              </BusinessPanel>
            </div>

            <div
              v-if="shellState === 'split' && showPanel"
              data-testid="business-panel-resizer"
              role="separator"
              tabindex="0"
              aria-orientation="vertical"
              :aria-label="t('shell.panel.resize')"
              :aria-valuemin="BUSINESS_HARD_MIN"
              :aria-valuenow="Math.round(effectivePanelWidth)"
              class="workspace-resizer workspace-resizer--left"
              :title="t('shell.panel.resize')"
              @pointerdown="onStartPanelResize"
              @dblclick.stop="onResetPanelWidth"
              @keydown.left.prevent="onResizePanelBy(24)"
              @keydown.right.prevent="onResizePanelBy(-24)"
            />
          </div>
        </div>
      </div>

      <!-- 设置大弹窗：所有入口（齿轮 / 更新指示器 / 快捷键命令 / `/settings` 深链）
         都打开这里。应用内入口不改路由，关闭即回到打开前的视图与状态；深链入口
         由上面的路由 watch 打开，关闭时把地址 replace 回下层视图。

         层级（Issue #887 C）：本弹窗和设置分区里再打开的对话框（快捷键录制、
         Agent 向导、知识库断开确认等）都经 ProductDialogShell → DialogContent →
         DialogPortal 挂到 body，同为 z-50。Reka 的 portal 在挂载时追加到 body 末尾，
         因此后打开的嵌套对话框 content 在 DOM 中晚于本弹窗 content 出现、绘制在
         其上方——不需要额外 z-index 令牌；AppShell.spec.ts 断言了该 DOM 顺序。 -->
      <Dialog :open="settingsDialogOpen" @update:open="!$event && onCloseSettingsDialog()">
        <!-- workspace recipe 自带 sm:h-* 与 max-h 上限；contentClass 连同基础 h-* 一起覆写，
           否则 sm 断点会回落到 recipe 的高度。 -->
        <ProductDialogShell
          :open="settingsDialogOpen"
          test-id="shell-settings-dialog"
          recipe="workspace"
          size="lg"
          headerless
          :content-class="'h-[85vh] max-h-none sm:h-[85vh] sm:max-w-6xl'"
          body-class="overflow-hidden p-0"
          :close-label="t('common.close')"
          @request-close="onCloseSettingsDialog"
        >
          <template #title>{{ t('setting.title') }}</template>
          <!-- UserSettingsView 根节点是 h-full，外层补齐高度链；视图自带内部滚动。
             Issue #927：视图自己渲染唯一的头部行（面包屑 / 恢复默认 / 关闭），
             所以弹窗壳不带标题栏；关闭仍统一走 closeSettingsDialog。 -->
          <div class="h-full min-h-0">
            <UserSettingsView
              :key="settingsDialogSession"
              :initial-tab="settingsDialogTab"
              @close="onCloseSettingsDialog"
            />
          </div>
        </ProductDialogShell>
      </Dialog>
    </div>
    <ProfileImportDialog
      v-if="desktopAccess?.profile?.profileKind === 'registered'"
      :open="profileImportOpen"
      :target="desktopAccess.profile"
      :profiles="desktopProfiles"
      :initial-source-id="profileImportSource"
      @update:open="onUpdateProfileImportOpen"
    />
    <CloudConnectionDialog
      v-if="isDesktop"
      :open="cloudConnectionOpen"
      :profile-name="desktopAccess?.profile?.displayName"
      :intent="cloudConnectionIntent"
      @update:open="onUpdateCloudConnectionOpen"
    />
    <slot name="profile-editor-dialog" />
  </MotionConfig>
</template>

<style scoped>
.workspace-stage {
  --workspace-well-radius: var(--radius-workspace);
  background: hsl(var(--workspace-shell));
}

.workspace-content-well {
  --background: var(--workspace-primary);
  margin: 4px var(--workspace-edge-inset) 6px var(--workspace-sidebar-gap);
  border-radius: var(--workspace-well-radius);
  background: hsl(var(--workspace-primary));
  box-shadow:
    0 0 0 1px hsl(var(--border-strong) / 0.58),
    0 6px 22px -18px hsl(var(--workspace-shadow) / 0.72),
    inset 0 1px 0 hsl(var(--foreground) / 0.025);
}

.workspace-primary-surface {
  --background: var(--workspace-primary);
  background: hsl(var(--workspace-primary));
}

.workspace-business-host {
  position: relative;
  transition:
    width 280ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease,
    visibility 0s;
}

.workspace-business-host[data-shell-hidden='true'] {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition-delay: 0s, 0s, 280ms;
}

.workspace-business-host--resizing {
  transition: none;
}

.workspace-primary-surface {
  transition: opacity 180ms ease;
}

.workspace-primary-surface[data-shell-hidden='true'] {
  opacity: 0;
  pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
  .workspace-business-host,
  .workspace-primary-surface {
    transition: none;
  }
}

.workspace-content-well.flex-row .workspace-business-host:not([data-shell-hidden='true']) {
  box-shadow: -1px 0 0 hsl(var(--border-subtle));
}

.workspace-business-surface {
  --background: var(--workspace-business);
  background: hsl(var(--workspace-business));
}

.workspace-resizer {
  position: absolute;
  top: 0;
  z-index: 40;
  height: 100%;
  width: 12px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  outline: none;
}

.workspace-resizer::after {
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 50%;
  width: 1px;
  border-radius: 999px;
  background: hsl(var(--border-strong) / 0.46);
  content: '';
  opacity: 0.62;
  transform: translateX(-50%);
  transition:
    width 120ms ease-out,
    opacity 120ms ease-out,
    background-color 120ms ease-out;
}

.workspace-resizer:hover,
.workspace-resizer:focus-visible {
  background: hsl(var(--primary) / 0.045);
}

.workspace-resizer:hover::after,
.workspace-resizer:focus-visible::after {
  width: 2px;
  background: hsl(var(--primary) / 0.92);
  opacity: 1;
}

.workspace-resizer--left {
  left: -6px;
}

@media (max-width: 1199px) {
  .workspace-stage {
    --workspace-well-radius: var(--radius-surface);
  }

  .workspace-content-well {
    margin-top: 3px;
    margin-bottom: 4px;
  }
}

@media (max-width: 767px) {
  .workspace-stage {
    --workspace-well-radius: 0px;
  }

  .workspace-content-well {
    margin: 0;
    border-radius: 0;
    box-shadow: none;
  }
}
</style>
