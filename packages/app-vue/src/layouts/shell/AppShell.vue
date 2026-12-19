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
import {
  AIStreamChannels,
  WindowChannels,
  DesktopProfileImportChannels,
} from '@memoflow/desktop-contracts';
import { DESKTOP_BRIDGE_KEY, DESKTOP_SYNC_STATUS_SERVICE_KEY } from '../../di/keys';
import {
  cloneVNode,
  computed,
  defineComponent,
  type Component,
  type PropType,
  type VNode,
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { storeToRefs } from 'pinia';
import { Button, Dialog, MotionConfig } from '@memoflow/ui-vue-shadcn';
import { useAppShellStore, MAX_BUSINESS_TABS } from './useAppShellStore';
import { provideTaskNativeSurface } from './useTaskNativeSurface';
import { provideGoalNativeSurface } from './useGoalNativeSurface';
import { canLeaveBusinessSurface } from './surface-leave-protocol';
import { GoalSurfaceLeaveGuardKey, GoalSurfaceStatusSinkKey } from '@memoflow/goal-ui';
import { useNativeBusinessPanelBridge } from './useNativeBusinessPanelBridge';
import { useShellRouterSync, moduleForPath, returnFromSettingsScene } from './useShellRouterSync';
import { isStandaloneSettingsPath } from './shell-scene';
import { useDesktopWindowControls } from '../../shared/composables/useDesktopWindowControls';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';
import { useNotificationAttentionQuery } from '@memoflow/notification-ui';
import { useCapsuleBadgeCounts } from './useCapsuleBadgeCounts';
import { resolveCapsuleBadgeValue } from './capsule-badge-value';
import {
  useAccountSignOut,
  useAccountStore,
  useAccountAvatar,
  useAuthenticationStore,
  AccountProfileEditorDialog,
} from '@memoflow/account-ui';
import { createProfileEditorIntent } from '@memoflow/account-ui/host';
import {
  ConversationSelectionKey,
  createConversationSelectionStore,
} from './conversation-selection';
import T3Surface from './T3Surface.vue';
const hasT3Host = injectAIAvailability('memoflow.t3Views', false);
import AIChatView from '@memoflow/ai-ui/views/AIChatView.vue';
import type { ConversationSummary } from '@memoflow/ai-ui/composables/types';
import { PanelLeft, SquarePen, Settings, X } from '@lucide/vue';
import AIWorkspacePane from './AIWorkspacePane.vue';
import ShellAccountMenu from './ShellAccountMenu.vue';
import WindowHeader from './WindowHeader.vue';
import type { WindowHeaderCapsule } from './window-header-capsule';
import DesktopUpdateShellIndicator from './DesktopUpdateShellIndicator.vue';
import SyncStatusIndicator from './SyncStatusIndicator.vue';
import GoalCapsulePreview from './previews/GoalCapsulePreview.vue';
import TaskCapsulePreview from './previews/TaskCapsulePreview.vue';
import RoutineCapsulePreview from '@memoflow/routine-ui/components/RoutineCapsulePreview';
import NoteCapsulePreview from './previews/NoteCapsulePreview.vue';
import ScheduleCapsulePreview from './previews/ScheduleCapsulePreview.vue';
import type { CalendarEventItem } from '@memoflow/schedule-ui';
import { NotificationCapsulePreview } from '@memoflow/notification-ui';
import ConversationSidebar, { type ArchivedConversationEntry } from './ConversationSidebar.vue';
import BusinessPanel from './BusinessPanel.vue';
import TodayOverviewPanel from './TodayOverviewPanel.vue';
import PanelErrorBoundary from './PanelErrorBoundary.vue';
import { resolvePanelRouteIdentity } from './panel-cache-key';
import { BusinessTabIdKey } from './useTabTitle';
import { DialogDraftScopeKey } from './dialog-draft-store';
import CloudConnectionDialog from './CloudConnectionDialog.vue';
import ProfileImportDialog from './ProfileImportDialog.vue';
import ProductDialogShell from '../../shared/components/ProductDialogShell.vue';
import { UserSettingsView } from '@memoflow/setting-ui';
import { useDesktopProfiles } from '../../shared/composables/useDesktopProfiles';
import { z } from 'zod';
import { BUSINESS_HARD_MIN } from './panel-geometry';
import { useShellScene } from './useShellScene';
import { useShellPanelResize } from './useShellPanelResize';
import {
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  MODULE_CAPSULES_KEY,
  PLUGIN_NAV_ENTRIES_KEY,
  PROFILE_EDITOR_INTENT_KEY,
} from '../../di/keys';
import { pluginNavCapsules } from './plugin-nav-capsules';
import { useDeviceKeymap } from '../../shared/keyboard/device-keymap';
import { keyboard } from '../../shared/keyboard/runtime';
import { keyboardModules } from '../../shared/keyboard/commands';
import { nextTick } from 'vue';
import { defaultModuleCapsules } from '../../di/navigation';
import { getProductTime } from '../../shared/utils/product-time';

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
const configuredModuleCapsules = inject(MODULE_CAPSULES_KEY, defaultModuleCapsules);
/** Desktop supplies plugin page entries; Web omits the key, so nothing changes. */
const pluginNavEntries = inject(PLUGIN_NAV_ENTRIES_KEY, null);

// 模块胶囊徽章：通知沿用 attention 查询，其余读各模块已有的面板数据源。
const { attentionCount: notificationAttentionCount } = useNotificationAttentionQuery();
const capsuleBadgeCounts = useCapsuleBadgeCounts();
function resolveCapsuleBadge(source: string | undefined): number | null {
  return resolveCapsuleBadgeValue(source, {
    goal: capsuleBadgeCounts.goal.value,
    task: capsuleBadgeCounts.task.value,
    routine: capsuleBadgeCounts.routine.value,
    schedule: capsuleBadgeCounts.schedule.value,
    knowledge: capsuleBadgeCounts.knowledge.value,
    notification: notificationAttentionCount.value,
  });
}

const headerCapsules = computed<WindowHeaderCapsule[]>(() => [
  ...configuredModuleCapsules.map((entry): WindowHeaderCapsule => ({
    id: entry.id,
    label: t(entry.title),
    route: entry.route,
    icon: entry.icon,
    placement: entry.id === 'schedule' || entry.id === 'notification' ? 'utility' : 'primary',
    previewSize: entry.previewSize,
    badge: resolveCapsuleBadge(entry.badgeSource),
  })),
  // Plugin page entries share the module list and disappear with the source.
  ...pluginNavCapsules(pluginNavEntries?.value ?? [], route.path),
]);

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

const conversationStatuses = computed(() => aiRef.value?.conversationStatuses ?? {});
const conversations = computed<ConversationSummary[]>(
  () => (aiRef.value?.conversationList ?? []) as ConversationSummary[],
);

function conversationTimestamp(item: ConversationSummary): number {
  const raw =
    (item as { updatedAt?: unknown }).updatedAt ?? (item as { createdAt?: unknown }).createdAt ?? 0;
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/** 今天 / 近 7 天 / 更早（本地时区自然日边界，V2 §5）。 */
const conversationGroups = computed(() => {
  const time = getProductTime();
  const todayMs = Number(time.calendar.startOfDay(Date.now()));
  const weekMs = Number(time.calendar.addDays(todayMs, -6));

  const buckets: Record<
    'today' | 'last7Days' | 'earlier',
    { id: string; title: string; timestamp: number }[]
  > = {
    today: [],
    last7Days: [],
    earlier: [],
  };
  for (const item of conversations.value.filter((item) => item.status !== 'Archived')) {
    const ts = conversationTimestamp(item);
    const entry = {
      id: String(item.id),
      title: (item as { name?: string }).name || t('common.untitled'),
      timestamp: ts,
    };
    if (ts >= todayMs) buckets.today.push(entry);
    else if (ts >= weekMs) buckets.last7Days.push(entry);
    else buckets.earlier.push(entry);
  }
  for (const bucket of Object.values(buckets)) {
    bucket.sort((a, b) => b.timestamp - a.timestamp);
  }
  return (
    [
      {
        labelKey: 'shell.conversation.today',
        items: buckets.today.map(({ id, title }) => ({ id, title })),
      },
      {
        labelKey: 'shell.conversation.last7Days',
        items: buckets.last7Days.map(({ id, title }) => ({ id, title })),
      },
      {
        labelKey: 'shell.conversation.earlier',
        items: buckets.earlier.map(({ id, title }) => ({ id, title })),
      },
    ] as const
  ).filter((group) => group.items.length > 0);
});

const activeConversationId = computed<string | null>(
  () => (aiRef.value?.chatConversationId as string | undefined) || null,
);
/**
 * 面板内的专注开关：视口强制的 focus 由面板改发 collapse-panel（#965），
 * 这里只处理几何允许时真正的 focus ⇄ split 切换。
 */
function handleToggleWorkspaceFocus(): void {
  store.toggleFocus();
  // 用户偏好与 viewport 临时约束分开；窄屏仍需满足几何下限。
  onViewportGeometryChange();
}

async function handleSelectConversation(id: string) {
  const summary = conversations.value.find((item) => String(item.id) === id);
  if (!summary) return;
  await aiRef.value?.selectConversation(summary);
  closeOverlaySidebar();
}

/**
 * 已归档投影：侧栏专属分区与恢复动作共用 #804 的归档数据通路
 * （useConversationProjection 的 Archived 分页 + setConversationStatus）。
 */
const archivedConversations = computed<ArchivedConversationEntry[]>(() => {
  const time = getProductTime();
  const search = aiRef.value?.archiveSearch;
  const rows = search?.archiveSearchTitle.value.trim()
    ? search.archiveSearchRows.value
    : conversations.value;
  return rows
    .filter((item) => item.status === 'Archived')
    .map((item) => {
      const ts = conversationTimestamp(item);
      return {
        id: String(item.id),
        title: item.name || t('common.untitled'),
        time: ts ? time.format.relative(ts) : '',
      };
    });
});
function handleArchiveConversation(id: string) {
  void aiRef.value?.archiveConversation(id);
}
function handleRestoreConversation(id: string) {
  void aiRef.value?.restoreConversation(id);
}
async function handleBulkConversationAction(
  action: 'archive' | 'restore' | 'delete',
  ids: string[],
) {
  const view = aiRef.value;
  if (!view) return ids.map((id) => ({ id, success: false }));
  if (action === 'archive') return view.archiveConversations(ids);
  if (action === 'delete') return view.deleteConversations(ids);
  return view.restoreConversations(ids);
}
function handleChangeArchivePage(direction: number) {
  void aiRef.value?.changeArchivePage?.(direction);
}
function handleDeleteConversation(id: string) {
  void aiRef.value?.deleteConversation(id);
}

/** 会话生命周期只更新 AI 区域，保留业务工作区与草稿。 */
function handleNewConversation() {
  closeOverlaySidebar();
  aiRef.value?.startNewConversation('chat');
}

// ── 用户 / 账户入口（顶部账户菜单，§9） ──
const authStore = useAuthenticationStore();
const accountStore = useAccountStore();
const { isAuthenticated } = storeToRefs(authStore);
const { isDesktopSignOut, confirmSignOut, executeSignOut } = useAccountSignOut();
const desktopAccess = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, ref(null));
useDeviceKeymap(() => authStore.getIdentityId, desktopAccess);
const cloudConnectionOpen = ref(false);
const cloudConnectionIntent = ref<'add_account' | 'reauthenticate'>('add_account');
const desktopBridge = inject(DESKTOP_BRIDGE_KEY, null);
const { profiles: desktopProfiles, refreshProfiles, switchProfile } = useDesktopProfiles();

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
async function addMenuAccount() {
  closeOverlaySidebar();
  await desktopBridge?.invoke(WindowChannels.TRANSITION_TO_PROFILE_ACCESS, {
    view: 'login',
  });
}
const userName = computed<string | undefined>(
  () =>
    desktopProfiles.value.find(
      (profile) => profile.profileId === desktopAccess.value?.profile?.profileId,
    )?.displayName ??
    desktopAccess.value?.profile?.displayName ??
    accountStore.currentAccount?.profile.nickname ??
    authStore.currentIdentity?.name,
);
const shellCloudConnected = computed(
  () =>
    isAuthenticated.value &&
    (!isDesktop ||
      (desktopAccess.value?.profile?.profileKind === 'registered' &&
        desktopAccess.value.cloudState !== 'REAUTH_REQUIRED' &&
        desktopAccess.value.cloudState !== 'ACCOUNT_CLOSED')),
);
const shellIdentityKind = computed<'local' | 'registered-local' | 'cloud'>(() => {
  if (shellCloudConnected.value) return 'cloud';
  if (desktopAccess.value?.profile) {
    return desktopAccess.value.profile.profileKind === 'local' ? 'local' : 'registered-local';
  }
  return accountStore.currentAccount ? 'registered-local' : 'local';
});

const {
  cloudSyncPending,
  cloudAlignedAt,
  dismissCloudAlignment,
  refresh: refreshAccountAvatar,
} = useAccountAvatar();
/** Only a cloud-bound Profile has a sync indicator; local accounts stay bare. */
const syncIndicatorVisible = computed(
  () => isDesktop && Boolean(desktopAccess.value?.profile?.cloudAccountId),
);

const needsEmailVerification = computed(
  () => isAuthenticated.value && authStore.currentIdentity?.emailVerified === false,
);

/**
 * 个人卡片（#856）：账户块只发出「打开编辑个人资料」意图，对话框由 #857 实现
 * 并消费同一个 intent（`open` 双向绑定）。壳内 provide，侧栏与后续对话框都读这一份。
 */
const profileEditorIntent = createProfileEditorIntent();
provide(PROFILE_EDITOR_INTENT_KEY, profileEditorIntent);
/** `v-model:open` bridge: the dialog closes through the same intent the sidebar opens. */
const profileEditorOpen = computed({
  get: () => profileEditorIntent.open.value,
  set: (open: boolean) => {
    profileEditorIntent.open.value = open;
  },
});

/** 云账户在账户块与个人卡片里显示邮箱；本地账户没有邮箱。 */
const accountEmail = computed<string | null>(() => authStore.currentIdentity?.email ?? null);

function goVerifyEmail() {
  void router.push({ path: '/auth', query: { scene: 'verify-email' } });
}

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
function openHeaderModule(payload: { id: string; route: string }): void {
  const entry = headerCapsules.value.find((item) => item.id === payload.id);
  if (!entry) return;
  // Host-provided surfaces own their route and never become module tabs.
  if (entry.external) {
    void sync.openSurfaceRoute(entry.route);
    return;
  }
  const module = moduleForPath(payload.route);
  if (!module) {
    void router.push(payload.route).catch(() => {});
    return;
  }
  void sync.openModule(module, payload.route);
}

function openHeaderPreviewModule(
  closePreview: () => void,
  payload: { id: string; route: string },
): void {
  closePreview();
  openHeaderModule(payload);
}

/** Phase 1 deep-link：Goal preview 项目进入精确对象路由。 */
function openHeaderGoalPreview(closePreview: () => void, goalId: string): void {
  openHeaderPreviewModule(closePreview, {
    id: 'goal',
    route: `/goals/${encodeURIComponent(goalId)}`,
  });
}

/** Phase 1 deep-link：Task preview 项目进入精确对象路由。 */
function openHeaderTaskPreview(closePreview: () => void, taskId: string): void {
  openHeaderPreviewModule(closePreview, {
    id: 'task',
    route: `/tasks/${encodeURIComponent(taskId)}`,
  });
}

function openHeaderRoutinePreview(closePreview: () => void, routineId: string): void {
  openHeaderPreviewModule(closePreview, {
    id: 'routine',
    route: `/routines?routine=${encodeURIComponent(routineId)}`,
  });
}

function openHeaderNotePreview(closePreview: () => void, noteId: string): void {
  openHeaderPreviewModule(closePreview, {
    id: 'note',
    route: `/repository?note=${encodeURIComponent(noteId)}`,
  });
}

function openHeaderScheduleItem(closePreview: () => void, event: CalendarEventItem): void {
  if (event.source === 'goal') {
    openHeaderGoalPreview(closePreview, event.originalId);
    return;
  }
  if (event.source === 'routine') {
    openHeaderRoutinePreview(closePreview, event.originalId);
    return;
  }
  if (event.source === 'task') {
    if (event.taskPlanId) {
      openHeaderTaskPreview(closePreview, event.taskPlanId);
      return;
    }
    openHeaderPreviewModule(closePreview, { id: 'task', route: '/tasks' });
    return;
  }
  openHeaderPreviewModule(closePreview, { id: 'schedule', route: '/schedule' });
}

function openHeaderNotificationDestination(
  closePreview: () => void,
  destination: { path: string; query?: Record<string, string> },
): void {
  closePreview();
  const resolved = router.resolve(destination);
  const module = moduleForPath(resolved.path);
  if (module) {
    void sync.openModule(module, resolved.fullPath);
    return;
  }
  void router.push(destination).catch(() => {});
}

function openPanelRoute(_module: 'goal' | 'task' | 'routine', path: string) {
  void router.push(path).catch(() => {});
}

/**
 * Settings entry points open the shell dialog instead of navigating to `/settings`.
 * In-app entry points leave the route untouched, so closing the dialog returns to
 * the exact workspace state (tabs, drafts, chat streaming) that was visible before.
 * A `/settings` deep link (typed URL, reload, or an in-app link) renders the same
 * workspace and opens the same dialog: the URL stays on the deep link while the
 * dialog is open, and closing it replaces the address with the underlying view.
 */
const settingsDialogOpen = ref(false);
function openT3Settings(...args: unknown[]) {
  openSettings(args[args.length - 1] === 'tools' ? '/settings?tab=ai-tools' : '/settings?tab=ai');
}
onMounted(() => {
  if (hasT3Host) desktopBridge?.on(AIStreamChannels.T3_SETTINGS, openT3Settings);
});
onBeforeUnmount(() => {
  if (hasT3Host) desktopBridge?.off(AIStreamChannels.T3_SETTINGS, openT3Settings);
});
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

function openCloudConnection() {
  closeOverlaySidebar();
  if (isDesktop) {
    cloudConnectionIntent.value = desktopAccess.value?.profile?.cloudAccountId
      ? 'reauthenticate'
      : 'add_account';
    cloudConnectionOpen.value = true;
    return;
  }
  void router.push('/auth').catch(() => {});
}

async function handleLogout() {
  closeOverlaySidebar();
  // The account menu never confirmed before; only the desktop "退出账号" adds
  // the dialog, and it is the same one the Settings section uses.
  if (isDesktopSignOut.value && !(await confirmSignOut())) return;
  await executeSignOut().catch(() => undefined);
}

// One KeepAlive entry per open tab. The child route identity still separates
// incompatible leaves inside a tab (e.g. Task list vs. Task detail).
const tabScopes = new Map<string, Component>();
const renderedTabId = computed(() => tabs.value.find((tab) => tab.route === route.fullPath)?.id);
watch(keepAliveInclude, (ids) => {
  for (const id of tabScopes.keys()) if (!ids.includes(id)) tabScopes.delete(id);
});
function tabScope(id: string) {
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
const keyboardDisposers: Array<() => void> = [];
for (const module of keyboardModules) {
  const enabled = () => headerCapsules.value.some((entry) => entry.id === module.id);
  keyboardDisposers.push(
    keyboard.register(
      `module.${module.id}.preview`,
      () => keyboard.togglePreview(module.id),
      enabled,
    ),
  );
  keyboardDisposers.push(
    keyboard.register(
      `module.${module.id}.activate`,
      async () => {
        keyboard.closePreview();
        await sync.activateOrOpenModule(
          module.id,
          headerCapsules.value.find((entry) => entry.id === module.id)?.route ?? module.route,
        );
      },
      enabled,
    ),
  );
}
keyboard.setPreviewEntry(() => {
  const id = keyboard.preview.value;
  const module = keyboardModules.find((entry) => entry.id === id);
  if (module) keyboard.engine.execute(`module.${module.id}.activate`);
});
keyboardDisposers.push(
  keyboard.register('layout.sidebar', handleShellSidebarToggle),
  keyboard.register('layout.panel', () => sync.togglePanel()),
  keyboard.register('conversation.new', handleNewConversation),
  keyboard.register('conversation.search', async () => {
    if (shellState.value === 'focus') await sync.closePanel();
    if (shellState.value === 'focus') return;
    await nextTick();
    aiWorkspaceRef.value?.reveal();
    await nextTick();
    const sidebars = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="conversation-sidebar"]'),
    ];
    const sidebar = sidebars.find((el) => el.getClientRects().length > 0);
    const input = sidebar?.querySelector<HTMLInputElement>(
      '[data-testid="conversation-search-input"]',
    );
    if (input) input.focus();
    else
      sidebar
        ?.querySelector<HTMLButtonElement>('[data-testid="conversation-search-toggle"]')
        ?.click();
  }),
  keyboard.register('app.shortcuts', () => openSettings('/settings?tab=shortcuts')),
);
for (const [id, direction] of [
  ['tab.next', 1],
  ['tab.previous', -1],
] as const) {
  keyboardDisposers.push(
    keyboard.register(
      id,
      () => {
        const index = tabs.value.findIndex((tab) => tab.id === activeTabId.value);
        const next = tabs.value[(index + direction + tabs.value.length) % tabs.value.length];
        return next ? sync.activateTab(next.id) : undefined;
      },
      () => tabs.value.length > 1,
    ),
  );
}
watch(
  () => route.fullPath,
  () => keyboard.closePreview(),
);
onBeforeUnmount(() => {
  keyboardDisposers.forEach((dispose) => dispose());
  keyboard.setPreviewEntry(() => {});
  keyboard.closePreview();
});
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
          @click="goVerifyEmail"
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
        @toggle-sidebar="handleShellSidebarToggle"
        @toggle-right-panel="() => void sync.togglePanel()"
        @go-back="router.back()"
        @go-forward="router.forward()"
        @open-module="openHeaderModule"
        @window-minimize="windowControls.minimizeWindow()"
        @window-toggle-maximize="windowControls.toggleMaximize()"
        @window-close="windowControls.closeWindow()"
      >
        <template #status-actions>
          <DesktopUpdateShellIndicator @open-updates="openUpdateSettings" />
          <SyncStatusIndicator
            :cloud-account-bound="syncIndicatorVisible"
            :cloud-state="desktopAccess?.cloudState"
            :avatar-pending="cloudSyncPending"
            :avatar-aligned-at="cloudAlignedAt"
            @request-avatar-refresh="() => void refreshAccountAvatar()"
            @dismiss-avatar-alignment="dismissCloudAlignment"
            @connect-cloud="openCloudConnection"
          />
          <Button
            variant="ghost"
            size="icon"
            class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            :aria-label="t('shell.account.settings')"
            :title="t('shell.account.settings')"
            data-testid="shell-open-settings"
            @click="openSettings()"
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
            @open-cloud-connection="openCloudConnection"
            @add-account="addMenuAccount"
            @switch-profile="switchProfile"
            @refresh-profiles="refreshProfiles"
            @logout="() => void handleLogout()"
          />
        </template>
        <template #capsule-preview-goal="{ closePreview }">
          <GoalCapsulePreview @select="openHeaderGoalPreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-task="{ closePreview }">
          <TaskCapsulePreview @select="openHeaderTaskPreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-routine="{ closePreview }">
          <RoutineCapsulePreview @select="openHeaderRoutinePreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-note="{ closePreview }">
          <NoteCapsulePreview @select="openHeaderNotePreview(closePreview, $event)" />
        </template>
        <template #capsule-preview-schedule="{ closePreview }">
          <ScheduleCapsulePreview @select="openHeaderScheduleItem(closePreview, $event)" />
        </template>
        <template #capsule-preview-notification="{ closePreview }">
          <NotificationCapsulePreview
            @navigate="openHeaderNotificationDestination(closePreview, $event)"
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
            :class="[
              !aiControlsAvailable && shellState === 'focus' ? 'shrink-0' : 'flex-1',
              { 'workspace-primary-surface--gutter': hasT3Host && shellState === 'split' },
            ]"
          >
            <T3Surface
              v-if="hasT3Host && aiControlsAvailable"
              surface="chat"
              :hidden="shellState === 'focus' || settingsDialogOpen"
            />
            <AIWorkspacePane
              v-else-if="aiControlsAvailable"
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
                    <span
                      v-if="!docked"
                      class="mx-1 h-4 w-px shrink-0 bg-border"
                      aria-hidden="true"
                    />
                  </template>
                </AIChatView>
              </template>
            </AIWorkspacePane>
            <AIChatView v-else />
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
                shellState === 'focus' ? '100%' : showPanel ? effectivePanelWidth() + 'px' : '0px',
            }"
          >
            <div
              class="workspace-business-surface h-full min-h-0 w-full overflow-hidden"
              data-testid="shell-business-pane"
            >
              <BusinessPanel
                :tabs="tabs"
                :active-tab-id="renderedTabId ?? null"
                :layout="layout"
                :panel-surface="panelSurface"
                :focus-exit-collapses-panel="viewportFocusForced"
                @activate-tab="(id: string) => void sync.activateTab(id)"
                @close-tab="(id: string) => void sync.closeTab(id)"
                @close-all-tabs="() => void sync.closeAllTabs()"
                @close-other-tabs="(id: string) => void sync.closeOtherTabs(id)"
                @show-home="() => void sync.goHome()"
                @toggle-focus="handleToggleWorkspaceFocus"
                @collapse-panel="() => void sync.closePanel()"
              >
                <template #home>
                  <TodayOverviewPanel
                    :active="showPanel && panelSurface === 'home'"
                    @open-route="openPanelRoute"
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
              :aria-valuenow="Math.round(effectivePanelWidth())"
              class="workspace-resizer workspace-resizer--left"
              :title="t('shell.panel.resize')"
              @pointerdown="startPanelResize"
              @dblclick.stop="resetPanelWidth"
              @keydown.left.prevent="resizePanelBy(24)"
              @keydown.right.prevent="resizePanelBy(-24)"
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
      <Dialog :open="settingsDialogOpen" @update:open="!$event && closeSettingsDialog()">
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
          @request-close="closeSettingsDialog"
        >
          <template #title>{{ t('setting.title') }}</template>
          <!-- UserSettingsView 根节点是 h-full，外层补齐高度链；视图自带内部滚动。
             Issue #927：视图自己渲染唯一的头部行（面包屑 / 恢复默认 / 关闭），
             所以弹窗壳不带标题栏；关闭仍统一走 closeSettingsDialog。 -->
          <div class="h-full min-h-0">
            <UserSettingsView
              :key="settingsDialogSession"
              :initial-tab="settingsDialogTab"
              @close="closeSettingsDialog"
            />
          </div>
        </ProductDialogShell>
      </Dialog>
    </div>
    <ProfileImportDialog
      v-if="desktopAccess?.profile?.profileKind === 'registered'"
      v-model:open="profileImportOpen"
      :target="desktopAccess.profile"
      :profiles="desktopProfiles"
      :initial-source-id="profileImportSource"
    />
    <CloudConnectionDialog
      v-if="isDesktop"
      v-model:open="cloudConnectionOpen"
      :profile-name="desktopAccess?.profile?.displayName"
      :intent="cloudConnectionIntent"
    />
    <AccountProfileEditorDialog v-model:open="profileEditorOpen" />
  </MotionConfig>
</template>

<style scoped>
.workspace-stage {
  --workspace-well-radius: var(--radius-workspace);
  background: hsl(var(--workspace-shell));
}

.workspace-sidebar-shell {
  --background: var(--workspace-navigation);
  background: hsl(var(--workspace-navigation));
  box-shadow: inset -1px 0 0 hsl(var(--border-subtle) / 0.7);
}

.workspace-content-well {
  --resizer-half-width: 6px;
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

/* Native child views sit above CSS stacking contexts. Keep the full hit area in Vue. */
.workspace-primary-surface--gutter {
  padding-right: var(--resizer-half-width);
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
  width: calc(2 * var(--resizer-half-width));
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

.workspace-resizer--right {
  right: calc((var(--workspace-sidebar-gap) / -2) - 6px);
}

.workspace-resizer--left {
  left: calc(-1 * var(--resizer-half-width));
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

.shell-sidebar-enter-active,
.shell-sidebar-leave-active {
  overflow: hidden;
  transition:
    width 180ms ease-out,
    opacity 180ms ease-out;
}

.shell-sidebar-enter-from,
.shell-sidebar-leave-to {
  width: 0 !important;
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .shell-sidebar-enter-active,
  .shell-sidebar-leave-active {
    transition: none;
  }
}
</style>
