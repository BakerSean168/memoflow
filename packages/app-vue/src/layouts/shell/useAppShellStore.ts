/**
 * App Shell UI Store (UI 重构 V2)
 *
 * 承载 ChatGPT 桌面式壳的视图状态：右侧面板 surface、业务多 Tab 集合、
 * 布局态（split / focus）、侧栏与面板宽度。localStorage 持久化工作区偏好，
 * 重启后还原上次打开的 Tabs、各自路由与全局用户布局选择；
 * AI 会话生命周期不改变业务工作区，viewport 自动 focus 仅临时生效。
 *
 * 契约（docs/UI_REDESIGN_V2_PLAN.md + 2026-07-14 壳层诊断修订）：
 * - §2.3 多 Tab：胶囊/深链落 Tab（同 module 已开则激活，否则新开）；
 *   上限 30，超限时最久未激活的 Tab 作为候选返回给 UI 提示（不自动关，避免丢状态）。
 * - 右侧面板显隐、活动 surface、左侧栏与 focus 互相独立；
 * - Home 是右侧面板无活动业务 Tab 时的 surface，不是 BusinessTab；
 * - STATE D 独立 Settings 不属于 BusinessTab / ShellModule。
 * - KeepAlive :include 由 tabs 派生，Tab 保活编辑器脏状态。
 *
 * 本 store 只存视图状态；URL 是活动 Tab 路由的持久化形式（§4），
 * router ↔ store 的双向同步在 useShellRouterSync（AppShell 消费），
 * 不在此处直连 router。
 */
import { defineStore } from 'pinia';
import type { PanelSurfaceStatus } from '@memoflow/ui-host-contracts';
import { BUSINESS_HARD_MIN, SIDEBAR_HARD_MIN, computePanelGeometry } from './panel-geometry';
// Residual 1001: sole clamp (local dual retired).
import { clamp } from './clamp';
import { canonicalizePersistedBusinessRoute } from './persisted-business-route';

/** 面板可容纳的最大 Tab 数（与 KeepAlive 容量保持一致）。 */
export const MAX_BUSINESS_TABS = 30;

const SIDEBAR_DEFAULT = 260;
// 面板绝对像素上下限由 panel-geometry 动态计算；此处仅保留偏好默认值种子。

export type ShellLayout = 'split' | 'focus';
export type PanelSurface = 'home' | 'business';
export type { PanelSurfaceStatus } from '@memoflow/ui-host-contracts';

/**
 * 布局来源（诊断修订 §4.2）：
 * - default：新开业务面板的初始状态；
 * - user：最大化/最小化按钮触发，空间恢复后不自动改回；
 * - viewport：空间不足自动触发，可在空间恢复后回到 split。
 */
export type ShellLayoutReason = 'default' | 'user' | 'viewport';
export type PanelWidthSource = 'responsive' | 'user';

/**
 * 进入独立设置场景前保存的 workspace 状态（Phase 0 / 诊断 UI-007）。
 * 返回设置时优先恢复 origin；origin 失效（Tab 被关）时才回 active tab，
 * 再回 `/`。origin 是会话内临时导航状态，不参与 localStorage 持久化。
 */
export interface ShellOrigin {
  /** 进入设置前的完整路由（含 query），如 `/goals/g-1?tab=x`。 */
  route: string;
  /** 进入设置前激活的业务 Tab id；Home surface 时为 null。 */
  tabId: string | null;
  /** 进入设置前的 BusinessPanel surface。 */
  panelSurface: PanelSurface;
  /** 进入设置前的布局态与来源，返回时恢复。 */
  layout: ShellLayout;
  layoutReason: ShellLayoutReason;
}

/** 胶囊/深链可落地的业务模块标识。Settings 已升为独立场景，不在此列。 */
export type ShellModule = 'goal' | 'task' | 'routine' | 'note' | 'notification' | 'schedule';
/** Plugin tabs are namespaced by their declared host route, not a built-in module. */
export type BusinessTabModule = ShellModule | `plugin:${string}`;
export const isPluginTabModule = (module: BusinessTabModule): module is `plugin:${string}` =>
  module.startsWith('plugin:');

/** 模块 Tab 标题的 i18n key（详情未就绪及列表页使用）。 */
export const MODULE_TITLE_KEYS: Record<ShellModule, string> = {
  goal: 'nav.capsule.goal',
  task: 'nav.capsule.task',
  routine: 'nav.capsule.routine',
  note: 'nav.capsule.note',
  notification: 'nav.capsule.notification',
  schedule: 'nav.schedule',
};

/**
 * 标题归属：module = 渲染时按 i18n key 翻译；object = 视图上报的对象名数据。
 * 结构字段而不是标题字符串内容决定归属，避免语言切换误改对象名。
 */
export type BusinessTabTitleSource = 'module' | 'object';

export interface BusinessTab {
  id: string;
  module: BusinessTabModule;
  route: string;
  title: string;
  /** 模块 Tab 的标题键；渲染时按当前语言翻译。对象 Tab 不设置。 */
  titleKey?: string;
  /**
   * 标题归属。旧持久化数据没有该字段，由 sanitizeLegacyTabs 迁移为 module；
   * 对象 Tab 显式写 object，标题只作为数据保存。
   */
  titleSource?: BusinessTabTitleSource;
  lastActiveAt: number;
}

export interface OpenTabInput {
  module: BusinessTabModule;
  route: string;
  title: string;
  /** 模块 Tab 传入；渲染时按当前语言翻译。对象 Tab 省略。 */
  titleKey?: string;
  intent: 'capsule' | 'deeplink';
}

export interface OpenTabResult {
  /**
   * 打开的 Tab id。超限未创建时为 ''（此时 evictionCandidateId 非 null）。
   */
  tabId: string;
  /**
   * 超限时的最久未激活 Tab 候选 id（UI 层确认后可 closeTab 后重试）；
   * 未超限时为 null。
   */
  evictionCandidateId: string | null;
}

interface AppShellState {
  tabs: BusinessTab[];
  activeTabId: string | null;
  rightPanelOpen: boolean;
  panelSurface: PanelSurface;
  surfaceStatus: PanelSurfaceStatus;
  /** Transient capability; never persisted. Restore rechecks the real owner before claiming. */
  businessControl: { ownerId: string; route: string; version: number } | null;
  businessControlVersion: number;
  layout: ShellLayout;
  layoutReason: ShellLayoutReason;
  /** 全局用户布局偏好；null 表示默认 split，不记录 viewport 临时约束。 */
  layoutPreference: ShellLayout | null;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  /**
   * 用户偏好面板宽度（像素）。
   * 渲染时用 computePanelGeometry clamp；窗口缩放不回写此值，
   * 避免把临时约束永久固化（侧栏折叠后应能回到更宽偏好）。
   */
  /** null means no user override; geometry derives the responsive 64% default. */
  panelWidth: number | null;
  /**
   * Distinguishes an intentional drag from legacy persisted pixel defaults.
   * Older persisted states do not contain this field and therefore hydrate as
   * `responsive`, so their stale 520px seed cannot override the new ratio.
   */
  panelWidthSource: PanelWidthSource;
  /**
   * 进入独立设置场景前保存的 workspace 状态（会话内，不持久化）。
   * 返回设置时优先恢复；origin 失效时才回 active tab，再回 `/`。
   */
  settingsOrigin: ShellOrigin | null;
  /** Settings-scene category navigation; transient and never persisted. */
  settingsNavigationOpen: boolean;
}

const BUSINESS_MODULES = new Set<ShellModule>([
  'goal',
  'task',
  'routine',
  'note',
  'notification',
  'schedule',
]);

let tabSeq = 0;
function nextTabId(module: BusinessTabModule): string {
  tabSeq += 1;
  return `tab-${module.replace(/[^a-zA-Z0-9_-]/g, '-')}-${Date.now().toString(36)}-${tabSeq}`;
}

// Residual 1001: clamp elevated to ./clamp.

function isBusinessModule(value: unknown): value is BusinessTabModule {
  return (
    typeof value === 'string' &&
    (BUSINESS_MODULES.has(value as ShellModule) || value.startsWith('plugin:/plugins/'))
  );
}

export const useAppShellStore = defineStore('app-shell', {
  state: (): AppShellState => ({
    tabs: [],
    activeTabId: null,
    rightPanelOpen: true,
    panelSurface: 'home',
    surfaceStatus: 'clean',
    businessControl: null,
    businessControlVersion: 0,
    layout: 'split',
    layoutReason: 'default',
    layoutPreference: null,
    sidebarCollapsed: false,
    sidebarWidth: SIDEBAR_DEFAULT,
    panelWidth: null,
    panelWidthSource: 'responsive',
    settingsOrigin: null,
    settingsNavigationOpen: false,
  }),

  getters: {
    /** 当前激活的 Tab（无面板时为 undefined）。 */
    activeTab(state): BusinessTab | undefined {
      return state.tabs.find((t) => t.id === state.activeTabId);
    },
    /** 是否处于纯 AI 态：右侧面板由用户关闭，和 Tab 集合无关。 */
    isChatOnly(state): boolean {
      return !state.rightPanelOpen;
    },
    /** <KeepAlive :include> 的名单（= 全部 Tab id，LRU 已在 openTab 控量）。 */
    keepAliveInclude(state): string[] {
      return state.tabs.map((t) => t.id);
    },
  },

  actions: {
    claimBusinessControl(ownerId: string, route: string, allowDirtyDraft = false): number {
      if (
        !ownerId.trim() ||
        this.businessControl ||
        (this.surfaceStatus !== 'clean' && !(allowDirtyDraft && this.surfaceStatus === 'dirty')) ||
        this.panelSurface !== 'business' ||
        this.activeTab?.route !== route
      )
        throw new Error('Business surface cannot be claimed');
      const version = ++this.businessControlVersion;
      this.businessControl = { ownerId, route, version };
      return version;
    },
    releaseBusinessControl(ownerId: string, version: number): boolean {
      if (this.businessControl?.ownerId !== ownerId || this.businessControl.version !== version)
        return false;
      this.businessControl = null;
      return true;
    },
    /**
     * 打开一个业务 Tab（V2 §2.3 打开规则 + Phase 1 收敛）。
     * - capsule 意图：同 module 已存在 → 激活并更新为 landing 路由/标题；否则新开。
     * - deeplink 意图：同 route 已存在 → 激活；否则新开（不抢占当前 Tab）。
     *
     * 多 Tab 产品决策（Phase 1 写入 contract）：同模块**不同对象**允许多 Tab
     * （deeplink 按 route 精确匹配，各对象独立保活）；capsule/landing 意图
     * 同模块**复用**一个 Tab 并切回列表页。
     *
     * 上限契约：Tab 数量不得超过 `MAX_BUSINESS_TABS`（= KeepAlive `max`）。
     * 超限时**不创建**新 Tab，返回最久未激活候选 id 交 UI 层决定
     * （确认后 closeTab 重试；取消则保持现状），避免"Tab 可见但实例被
     * 缓存层静默驱逐"（诊断 UI-005）。
     */
    openTab(input: OpenTabInput): OpenTabResult {
      if (this.businessControl) {
        return { tabId: this.activeTabId ?? '', evictionCandidateId: null };
      }
      const now = Date.now();

      const existing =
        input.intent === 'capsule'
          ? this.tabs.find((t) => t.module === input.module)
          : this.tabs.find((t) => t.route === input.route);

      if (existing) {
        existing.route = input.route;
        existing.title = input.title;
        if (input.titleKey) {
          existing.titleKey = input.titleKey;
          existing.titleSource = 'module';
        } else {
          delete existing.titleKey;
          existing.titleSource = 'object';
        }
        existing.lastActiveAt = now;
        this.activeTabId = existing.id;
        this.rightPanelOpen = true;
        this.panelSurface = 'business';
        return { tabId: existing.id, evictionCandidateId: null };
      }

      // 超限：不创建，返回最久未激活候选（UI 层确认后 closeTab 重试）。
      if (this.tabs.length >= MAX_BUSINESS_TABS) {
        const candidate = this.tabs.reduce<BusinessTab | null>(
          (oldest, t) => (!oldest || t.lastActiveAt < oldest.lastActiveAt ? t : oldest),
          null,
        );
        return { tabId: '', evictionCandidateId: candidate?.id ?? null };
      }

      const tab: BusinessTab = {
        id: nextTabId(input.module),
        module: input.module,
        route: input.route,
        title: input.title,
        ...(input.titleKey
          ? { titleKey: input.titleKey, titleSource: 'module' as const }
          : { titleSource: 'object' as const }),
        lastActiveAt: now,
      };
      this.tabs.push(tab);
      this.activeTabId = tab.id;
      this.rightPanelOpen = true;
      this.panelSurface = 'business';

      return { tabId: tab.id, evictionCandidateId: null };
    },

    /** 激活已存在的 Tab，刷新其 LRU 时间戳。 */
    activateTab(tabId: string): void {
      if (this.businessControl && tabId !== this.activeTabId) return;
      const tab = this.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      tab.lastActiveAt = Date.now();
      this.activeTabId = tabId;
      this.rightPanelOpen = true;
      this.panelSurface = 'business';
    },

    /**
     * 关闭一个 Tab。若关的是活动 Tab，则切到相邻 Tab（优先右侧，
     * 否则左侧）。关掉最后一个 Tab → 回 STATE A（activeTabId = null）。
     * 返回关闭后应导航到的路由（活动 Tab 的路由，或 null 表示回 '/'）。
     */
    closeTab(tabId: string): string | null {
      if (this.businessControl) return this.activeTab?.route ?? null;
      const index = this.tabs.findIndex((t) => t.id === tabId);
      if (index === -1) return this.activeTab?.route ?? null;

      const wasActive = this.activeTabId === tabId;
      this.tabs.splice(index, 1);

      if (this.tabs.length === 0) {
        this.activeTabId = null;
        this.panelSurface = 'home';
        this.rightPanelOpen = true;
        this.surfaceStatus = 'clean';
        return null;
      }

      if (wasActive) {
        const neighbor = this.tabs[index] ?? this.tabs[index - 1];
        if (neighbor) {
          neighbor.lastActiveAt = Date.now();
          this.activeTabId = neighbor.id;
          this.panelSurface = 'business';
          return neighbor.route;
        }
      }
      return this.activeTab?.route ?? null;
    },

    /** 清空业务 Tab 并回到 Home；右侧面板显隐保持独立。 */
    closeAllTabs(): void {
      if (this.businessControl) return;
      this.tabs = [];
      this.activeTabId = null;
      this.panelSurface = 'home';
      this.surfaceStatus = 'clean';
    },

    /** Keep the context-clicked Tab and make it the active business surface. */
    closeOtherTabs(tabId: string): void {
      if (this.businessControl) return;
      const tab = this.tabs.find((item) => item.id === tabId);
      if (!tab) return;
      this.tabs = [tab];
      this.activateTab(tabId);
    },

    /** 用户显式隐藏右侧面板；保留 Tab、surface、草稿和 focus 偏好。 */
    closeRightPanel(): void {
      if (this.businessControl) return;
      this.rightPanelOpen = false;
    },

    toggleRightPanel(): void {
      if (this.businessControl) return;
      this.rightPanelOpen = !this.rightPanelOpen;
    },

    /** 显式回到右侧 Home。业务 Tab 继续保活，可稍后恢复。 */
    showHome(): void {
      if (this.businessControl) return;
      this.rightPanelOpen = true;
      this.panelSurface = 'home';
      this.surfaceStatus = 'clean';
    },

    /**
     * 展示业务 surface 但不切换 Tab（宿主页，如插件页，走路由而不创建 Tab）。
     * 已有 Tab 继续保活，activeTabId 不变，由渲染层按当前路由决定高亮。
     */
    showBusinessSurface(): void {
      if (this.businessControl) return;
      this.rightPanelOpen = true;
      this.panelSurface = 'business';
    },

    setSurfaceStatus(status: PanelSurfaceStatus): void {
      this.surfaceStatus = status;
    },

    /**
     * 进入独立设置场景前保存 origin（useShellRouterSync 在 afterEach 中调用）。
     * origin 只存会话状态，不持久化；进入设置前的 workspace 实例保持常驻。
     */
    saveSettingsOrigin(origin: ShellOrigin): void {
      this.settingsOrigin = origin;
    },

    /** 离开设置场景后清除 origin（返回恢复动作或浏览器导航触发）。 */
    clearSettingsOrigin(): void {
      this.settingsOrigin = null;
    },

    /**
     * 清理历史持久化中的 Settings Tab 等非业务模块条目。
     * Settings 已升级为独立场景，不再属于 BusinessTab。
     */
    sanitizeLegacyTabs(): void {
      const next = this.tabs
        .filter(
          (tab) =>
            isBusinessModule(tab.module) &&
            // Residual 539: retired existing-note editor routes (/note/:id) no longer exist
            // Residual 885: portable boundary re-lock — strip /note tabs from persisted shell state.
            !(
              tab.route === '/note' ||
              tab.route.startsWith('/note/') ||
              tab.route.startsWith('/note?')
            ),
        )
        .map((tab) => {
          const route = canonicalizePersistedBusinessRoute(tab.route);
          // Object titles are data and must survive hydration untouched.
          if (tab.titleSource === 'object' || isPluginTabModule(tab.module))
            return { ...tab, route, titleSource: 'object' as const, titleKey: undefined };
          // Tabs persisted before titleSource existed were always module-owned:
          // no production writer ever persisted an object title.
          return {
            ...tab,
            route,
            titleSource: 'module' as const,
            titleKey: tab.titleKey ?? MODULE_TITLE_KEYS[tab.module],
          };
        });
      const tabsChanged =
        next.length !== this.tabs.length ||
        next.some(
          (tab, index) =>
            tab.route !== this.tabs[index]?.route ||
            tab.titleSource !== this.tabs[index]?.titleSource ||
            tab.titleKey !== this.tabs[index]?.titleKey,
        );
      if (tabsChanged) {
        this.tabs = next;
        if (this.activeTabId && !next.some((tab) => tab.id === this.activeTabId)) {
          this.activeTabId = next.length > 0 ? next[next.length - 1]!.id : null;
        }
        if (next.length === 0) {
          this.panelSurface = 'home';
        }
      }

      // 工作流内容由 AI 会话恢复后重新声明，不能盲信历史 surface。
      if ((this.panelSurface as string) === 'workflow') {
        this.panelSurface = this.activeTabId ? 'business' : 'home';
      }
    },

    /** 更新某 Tab 的当前路由（Tab 内导航时由 AppShell 回写）。 */
    setTabRoute(tabId: string, route: string): void {
      if (
        this.businessControl &&
        (tabId !== this.activeTabId || route !== this.businessControl.route)
      )
        return;
      const tab = this.tabs.find((t) => t.id === tabId);
      if (tab) {
        if (tab.route !== route) this.setTabTitle(tabId, null);
        tab.route = route;
        this.rightPanelOpen = true;
        this.panelSurface = 'business';
      }
    },

    /** Object titles are data, not translation keys; null restores the module label. */
    setTabTitle(tabId: string, title: string | null): void {
      const tab = this.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (title) {
        tab.title = title;
        tab.titleSource = 'object';
        delete tab.titleKey;
      } else if (!isPluginTabModule(tab.module)) {
        tab.title = '';
        tab.titleSource = 'module';
        tab.titleKey = MODULE_TITLE_KEYS[tab.module];
      }
    },

    setActiveTabTitle(title: string): void {
      if (this.activeTabId) this.setTabTitle(this.activeTabId, title);
    },

    setLayout(layout: ShellLayout, reason: ShellLayoutReason = 'default'): void {
      this.layout = layout;
      this.layoutReason = reason;
      if (reason === 'user') this.layoutPreference = layout;
    },

    /** 空间恢复或持久化恢复时应用全局偏好，绝不固化 viewport focus。 */
    restoreLayoutPreference(): void {
      const preferred = this.layoutPreference;
      const valid = preferred === 'focus' || preferred === 'split';
      this.setLayout(valid ? preferred : 'split', valid ? 'user' : 'default');
    },

    /** B ⇄ C 切换（分栏 ⇄ 专注）；保存工作区的用户显式选择。 */
    toggleFocus(): void {
      this.setLayout(this.layout === 'focus' ? 'split' : 'focus', 'user');
    },

    toggleSidebar(): void {
      this.sidebarCollapsed = !this.sidebarCollapsed;
    },

    setSidebarCollapsed(collapsed: boolean): void {
      this.sidebarCollapsed = collapsed;
    },

    toggleSettingsNavigation(): void {
      this.settingsNavigationOpen = !this.settingsNavigationOpen;
    },

    setSettingsNavigationOpen(open: boolean): void {
      this.settingsNavigationOpen = open;
    },

    setSidebarWidth(width: number, maxWidth = Number.POSITIVE_INFINITY): void {
      if (!Number.isFinite(width)) return;
      const upper = Math.max(SIDEBAR_HARD_MIN, maxWidth);
      this.sidebarWidth = clamp(width, SIDEBAR_HARD_MIN, upper);
    },

    /**
     * 写入用户偏好面板宽度（仅用户拖拽/双击重置调用）。
     * 窗口 resize 不得调用此方法写入 clamp 结果。
     */
    setPanelWidth(width: number): void {
      if (!Number.isFinite(width)) return;
      this.panelWidth = Math.max(BUSINESS_HARD_MIN, Math.round(width));
      this.panelWidthSource = 'user';
    },

    /** Return to the responsive business-dominant ratio at every viewport. */
    resetPanelWidthPreference(): void {
      this.panelWidth = null;
      this.panelWidthSource = 'responsive';
    },

    /**
     * 按当前视口与侧栏占用计算合法有效宽度（不回写偏好）。
     * 渲染层 / 拖拽结束校验使用。
     */
    resolvePanelWidth(viewportWidth: number, sidebarOccupiedWidth: number): number {
      return computePanelGeometry({
        viewportWidth,
        sidebarOccupiedWidth,
        preferredPanelWidth:
          this.panelWidthSource === 'user' ? (this.panelWidth ?? undefined) : undefined,
      }).panelWidth;
    },
  },

  persist: {
    afterHydrate: ({ store }) => store.restoreLayoutPreference(),
    pick: [
      'tabs',
      'activeTabId',
      'rightPanelOpen',
      'panelSurface',
      'layoutPreference',
      'sidebarCollapsed',
      'sidebarWidth',
      'panelWidth',
      'panelWidthSource',
    ] as string[],
  },
});
