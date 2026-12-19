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
import { WindowChannels, DesktopProfileImportChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_BRIDGE_KEY, DESKTOP_SYNC_STATUS_SERVICE_KEY } from '../../di/keys';
import { computed, inject, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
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
import { useShellRouterSync, moduleForPath, returnFromSettingsScene } from './useShellRouterSync';
import type { ShellModule } from './useAppShellStore';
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
import AIChatView from '@memoflow/ai-ui/views/AIChatView.vue';
import type { ConversationSummary } from '@memoflow/ai-ui/composables/types';
import { PanelLeft, SquarePen, X } from '@lucide/vue';
import AIWorkspacePane from './AIWorkspacePane.vue';
import ShellWorkspace from './ShellWorkspace.vue';
import type { WindowHeaderCapsule } from './window-header-capsule';
import type { CalendarEventItem } from '@memoflow/schedule-ui';
import ConversationSidebar, { type ArchivedConversationEntry } from './ConversationSidebar.vue';
import { DialogDraftScopeKey } from './dialog-draft-store';
import { useDesktopProfiles } from '../../shared/composables/useDesktopProfiles';
import { z } from 'zod';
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
  void aiRef.value?.changeArchivePage(direction);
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

function openPanelRoute(_module: ShellModule, path: string) {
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
// Tab scope components live in ShellWorkspace (same watch over keepAliveInclude).
const renderedTabId = computed(() => tabs.value.find((tab) => tab.route === route.fullPath)?.id);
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
    :on-go-back="() => router.back()"
    :on-go-forward="() => router.forward()"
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
    :on-activate-tab="(id: string) => void sync.activateTab(id)"
    :on-close-tab="(id: string) => void sync.closeTab(id)"
    :on-close-all-tabs="() => void sync.closeAllTabs()"
    :on-close-other-tabs="(id: string) => void sync.closeOtherTabs(id)"
    :on-go-home="() => void sync.goHome()"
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
