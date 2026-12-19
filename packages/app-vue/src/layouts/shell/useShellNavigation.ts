/**
 * AppShell navigation surface（#1677 AppShell-4 shell-navigation）
 *
 * 从 AppShell 抽出的导航面协调逻辑：
 * - 窗口顶栏胶囊投影：`MODULE_CAPSULES_KEY` 宿主覆写清单的标题/位置/徽标
 *   （徽标沿用 `useCapsuleBadgeCounts` + `useNotificationAttentionQuery` 与
 *   `resolveCapsuleBadgeValue` 的既有口径），以及宿主插件入口 `pluginNavCapsules`；
 * - 模块/预览/通知跳转与 Tab 动作：`openHeaderModule`（宿主插件页走
 *   `openSurfaceRoute`、内置模块走 `openModule`、其余直接 `router.push`）、
 *   Goal/Task/Routine/Note 预览 deep-link、日程条目与通知目的地的路由解析，
 *   以及 Tab 切换/关闭/回 Home、面板路由与顶栏前进/后退；
 * - 导航选中态：`renderedTabId`（当前路由对应 Tab 的 KeepAlive key）；
 * - 快捷入口键盘命令（`module.*.preview/activate`、`preview.open` 入口、
 *   `layout.sidebar/panel`、`conversation.new/search`、`tab.next/previous`、
 *   `app.shortcuts`）与路由变化/卸载时的预览关闭。
 *
 * 纯结构拆分：组合式不新增 DOM、样式与文案，不新增 `provide`/弹窗/Toast；
 * 失败提示沿用既有「`router.push(...).catch(() => {})` 吞掉失败、不常驻、
 * 不引起布局位移」语义（`useShellRouterSync` 的 busy/dirty 协议原样保留）。
 * 状态与持久化仍归 `useAppShellStore` / `useShellRouterSync`，DOM 呈现仍在
 * `ShellWorkspace` 与 `WindowHeader` / `ModuleCapsule`。设置对话框
 * （AppShell-5）由 `useShellSettingsSurface` 持有，经调用方注入的
 * `openSettings` 承接既有「先关 overlay 侧栏再打开」时序。
 */
import { computed, inject, nextTick, watch, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import type { CalendarEventItem } from '@memoflow/schedule-ui';
import { useNotificationAttentionQuery } from '@memoflow/notification-ui';
import { MODULE_CAPSULES_KEY, PLUGIN_NAV_ENTRIES_KEY } from '../../di/keys';
import { defaultModuleCapsules } from '../../di/navigation';
import { keyboard } from '../../shared/keyboard/runtime';
import { keyboardModules, type KeyboardCommandId } from '../../shared/keyboard/commands';
import { useCapsuleBadgeCounts } from './useCapsuleBadgeCounts';
import { resolveCapsuleBadgeValue } from './capsule-badge-value';
import { pluginNavCapsules } from './plugin-nav-capsules';
import { moduleForPath, type useShellRouterSync } from './useShellRouterSync';
import type { ShellModule, useAppShellStore } from './useAppShellStore';
import type { useShellConversationSurface } from './useShellConversationSurface';
import type { WindowHeaderCapsule } from './window-header-capsule';

type ShellRouterSync = ReturnType<typeof useShellRouterSync>;
type ShellConversationSurface = ReturnType<typeof useShellConversationSurface>;
type AppShellStore = ReturnType<typeof useAppShellStore>;

export interface ShellAiWorkspaceControls {
  /** 展开/收起 AI 侧栏（overlay 或 docked）。 */
  toggle: () => void;
  /** 展开 AI 侧栏并显示会话搜索（键盘 `/`）。 */
  reveal: () => void;
}

export interface UseShellNavigationOptions {
  /** `useAppShellStore()` 实例（Tab 列表、活动 Tab 与 Tab 动作）。 */
  store: AppShellStore;
  /** `useShellRouterSync()` 实例（模块/面板/设置场景动作）。 */
  sync: ShellRouterSync;
  /** `useShellScene().shellState`（focus 态下侧栏命令的语义）。 */
  shellState: Ref<'chat' | 'split' | 'focus'>;
  /** AI 常驻列引用（侧栏切换与搜索的命令出口）。 */
  aiWorkspaceRef: Ref<ShellAiWorkspaceControls | null>;
  /** 会话面动作：键盘 `conversation.new` 走同一入口。 */
  conversation: Pick<ShellConversationSurface, 'newConversation'>;
  /**
   * 打开设置对话框（AppShell-5 `useShellSettingsSurface` 持有）；
   * `'/settings?tab=...'` 走既有入口，由该组合式先关 overlay 侧栏再写对话框状态。
   */
  openSettings: (path?: string) => void;
}

export interface ShellNavigationSurface {
  // ── 导航呈现 / 选中态与徽标投影 ──
  headerCapsules: Ref<WindowHeaderCapsule[]>;
  /** 当前路由对应 Tab 的 KeepAlive key；插件页独立 surface 时无对应 Tab。 */
  renderedTabId: Ref<string | undefined>;
  // ── 模块 / 预览 / 通知跳转 ──
  openHeaderModule: (payload: { id: string; route: string }) => void;
  openHeaderGoalPreview: (closePreview: () => void, goalId: string) => void;
  openHeaderTaskPreview: (closePreview: () => void, taskId: string) => void;
  openHeaderRoutinePreview: (closePreview: () => void, routineId: string) => void;
  openHeaderNotePreview: (closePreview: () => void, noteId: string) => void;
  openHeaderScheduleItem: (closePreview: () => void, event: CalendarEventItem) => void;
  openHeaderNotificationDestination: (
    closePreview: () => void,
    destination: { path: string; query?: Record<string, string> },
  ) => void;
  openPanelRoute: (module: ShellModule, path: string) => void;
  goBack: () => void;
  goForward: () => void;
  // ── Tab 动作 ──
  activateTab: (id: string) => void;
  closeTab: (id: string) => void;
  closeAllTabs: () => void;
  closeOtherTabs: (id: string) => void;
  goHome: () => void;
  /** 注册快捷入口命令并监听路由变化关闭预览；返回卸载时的统一释放函数。 */
  installShortcuts: () => () => void;
}

export function useShellNavigation(options: UseShellNavigationOptions): ShellNavigationSurface {
  const { store, sync, shellState, aiWorkspaceRef, conversation, openSettings } = options;
  const router = useRouter();
  const route = useRoute();
  const { t } = useI18n();

  // ── 导航呈现：模块胶囊徽标投影 + 宿主插件入口（宿主不提供时 Web 不变） ──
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

  // ── 模块 / 预览 / 通知跳转 ──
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

  // ── 面板路由 / Tab 动作 / 顶栏前进后退 ──
  function openPanelRoute(_module: ShellModule, path: string) {
    void router.push(path).catch(() => {});
  }

  // One KeepAlive entry per open tab. The child route identity still separates
  // incompatible leaves inside a tab (e.g. Task list vs. Task detail).
  // Tab scope components live in ShellWorkspace (same watch over keepAliveInclude).
  const renderedTabId = computed(() => store.tabs.find((tab) => tab.route === route.fullPath)?.id);

  function activateTab(id: string): void {
    void sync.activateTab(id);
  }
  function closeTab(id: string): void {
    void sync.closeTab(id);
  }
  function closeAllTabs(): void {
    void sync.closeAllTabs();
  }
  function closeOtherTabs(id: string): void {
    void sync.closeOtherTabs(id);
  }
  function goHome(): void {
    void sync.goHome();
  }
  function goBack(): void {
    router.back();
  }
  function goForward(): void {
    router.forward();
  }

  // ── 快捷入口命令 ──
  function installShortcuts(): () => void {
    const disposers: Array<() => void> = [];
    const registered: Array<KeyboardCommandId> = [];
    const register = (
      id: KeyboardCommandId,
      handler: () => void | Promise<unknown>,
      available?: () => boolean,
    ) => {
      registered.push(id);
      disposers.push(keyboard.register(id, handler, available));
    };
    for (const module of keyboardModules) {
      const enabled = () => headerCapsules.value.some((entry) => entry.id === module.id);
      register(`module.${module.id}.preview`, () => keyboard.togglePreview(module.id), enabled);
      register(
        `module.${module.id}.activate`,
        async () => {
          keyboard.closePreview();
          await sync.activateOrOpenModule(
            module.id,
            headerCapsules.value.find((entry) => entry.id === module.id)?.route ?? module.route,
          );
        },
        enabled,
      );
    }
    keyboard.setPreviewEntry(() => {
      const id = keyboard.preview.value;
      const module = keyboardModules.find((entry) => entry.id === id);
      if (module) keyboard.engine.execute(`module.${module.id}.activate`);
    });
    register('layout.sidebar', async () => {
      if (shellState.value === 'focus') await sync.closePanel();
      if (shellState.value === 'focus') return;
      await nextTick();
      aiWorkspaceRef.value?.toggle();
    });
    register('layout.panel', () => sync.togglePanel());
    register('conversation.new', () => conversation.newConversation());
    register('conversation.search', async () => {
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
    });
    register('app.shortcuts', () => openSettings('/settings?tab=shortcuts'));
    for (const [id, direction] of [
      ['tab.next', 1],
      ['tab.previous', -1],
    ] as const) {
      register(
        id,
        () => {
          const index = store.tabs.findIndex((tab) => tab.id === store.activeTabId);
          const next = store.tabs[(index + direction + store.tabs.length) % store.tabs.length];
          return next ? sync.activateTab(next.id) : undefined;
        },
        () => store.tabs.length > 1,
      );
    }
    const stopRoutePreview = watch(
      () => route.fullPath,
      () => keyboard.closePreview(),
    );
    return () => {
      // 释放顺序与旧 AppShell 一致：倒序注销命令。
      for (let index = disposers.length - 1; index >= 0; index -= 1) disposers[index]!();
      keyboard.setPreviewEntry(() => {});
      keyboard.closePreview();
      stopRoutePreview();
    };
  }

  return {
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
  };
}
