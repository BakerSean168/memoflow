/** @vitest-environment happy-dom */

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  moduleForPath,
  MODULE_TITLE_KEYS,
  isStandaloneSettingsPath,
  resolveEntryLayout,
  AUTO_FOCUS_VIEWPORT,
} from './useShellRouterSync';
import { useShellRouterSync } from './useShellRouterSync';
import { resolveTabTitle } from './useTabTitle';
import { MAX_BUSINESS_TABS, useAppShellStore } from './useAppShellStore';
import { PLUGIN_NAV_ENTRIES_KEY } from '../../di/keys';
import { createI18nPlugin, setI18nLocale } from '../../plugins/i18n';
import { productionLocaleMessages } from '../../locales/production-messages';

const originalInnerWidth = window.innerWidth;

const confirmState = vi.hoisted(() => {
  let answer = false;
  const calls: unknown[] = [];
  return {
    calls,
    setAnswer(value: boolean) {
      answer = value;
    },
    reset() {
      answer = false;
      calls.length = 0;
    },
    call(options: unknown): Promise<boolean> {
      calls.push(options);
      return Promise.resolve(answer);
    },
  };
});

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: unknown) => confirmState.call(options),
  };
});

afterEach(async () => {
  await setI18nLocale('en-US');
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: originalInnerWidth,
  });
});

describe('moduleForPath (V2 §3 module matrix + settings scene D)', () => {
  it('maps every business route family to its shell module', () => {
    expect(moduleForPath('/goals')).toBe('goal');
    expect(moduleForPath('/goals/g-1')).toBe('goal');
    expect(moduleForPath('/goals/g-1/key-results/kr-1')).toBe('goal');
    expect(moduleForPath('/tasks')).toBe('task');
    expect(moduleForPath('/tasks/t-1')).toBe('task');
    expect(moduleForPath('/routines')).toBe('routine');
    expect(moduleForPath('/routines/r-1')).toBe('routine');
    expect(moduleForPath('/repository')).toBe('note');
    // retired /note/:id editor route no longer maps into the shell
    expect(moduleForPath('/note/n-1')).toBeNull();
    // Legacy Reminder routes are physically retired; notifications remain a shell module.
    expect(moduleForPath('/reminders')).toBeNull();
    expect(moduleForPath('/notifications')).toBe('notification');
    expect(moduleForPath('/sse-monitor')).toBe('notification');
    expect(moduleForPath('/schedule')).toBe('schedule');
    expect(moduleForPath('/schedule/calendar')).toBe('schedule');
  });

  it('does not map settings/account into BusinessTab modules', () => {
    expect(moduleForPath('/settings')).toBeNull();
    expect(moduleForPath('/settings/')).toBeNull();
    expect(moduleForPath('/account')).toBeNull();
    expect(moduleForPath('/account/center')).toBeNull();
    expect(isStandaloneSettingsPath('/settings')).toBe(true);
    expect(isStandaloneSettingsPath('/settings/anything')).toBe(true);
    expect(isStandaloneSettingsPath('/account/center')).toBe(true);
    expect(isStandaloneSettingsPath('/tasks')).toBe(false);
  });

  it('returns null for shell-external and unknown paths', () => {
    expect(moduleForPath('/')).toBeNull();
    expect(moduleForPath('/auth')).toBeNull();
    expect(moduleForPath('/custom-notification')).toBeNull();
    expect(moduleForPath('/notes-typo')).toBeNull();
  });

  it('does not treat prefix-similar paths as module routes', () => {
    // '/notes' is not '/note' nor '/notifications'
    expect(moduleForPath('/notes')).toBeNull();
    expect(moduleForPath('/goalsmith')).toBeNull();
  });

  it('has a tab title key for every shell module', () => {
    for (const key of Object.values(MODULE_TITLE_KEYS)) {
      expect(key).toMatch(/^nav\./);
    }
    expect(MODULE_TITLE_KEYS).not.toHaveProperty('setting');
  });
});

describe('resolveEntryLayout (schedule/settings no longer force focus)', () => {
  it('auto-focuses only when the viewport cannot host a safe split', () => {
    expect(resolveEntryLayout(900, 'split', 'default')).toEqual({
      layout: 'focus',
      reason: 'viewport',
    });
    expect(resolveEntryLayout(AUTO_FOCUS_VIEWPORT, 'split', 'default')).toBeNull();
    expect(resolveEntryLayout(1200, 'split', 'default')).toBeNull();
  });

  it('auto-focuses when geometry reports canSplit=false even on wide viewports', () => {
    expect(resolveEntryLayout(1024, 'split', 'default', false)).toEqual({
      layout: 'focus',
      reason: 'viewport',
    });
    expect(resolveEntryLayout(1200, 'split', 'default', true)).toBeNull();
  });

  it('preserves explicit user focus when re-entering a module on a wide viewport', () => {
    expect(resolveEntryLayout(1400, 'focus', 'user')).toBeNull();
  });

  it('can restore split when previous focus was viewport-driven and space returns', () => {
    expect(resolveEntryLayout(1400, 'focus', 'viewport')).toEqual({
      layout: 'split',
      reason: 'default',
    });
  });
});

// The real plugin/singleton so locale switches exercise the same setI18nLocale
// path as preference hydration in the app.
const i18n = createI18nPlugin('en-US', productionLocaleMessages['en-US']);
const translate = (key: string): string => i18n.global.t(key);

async function mountRouterSync(initialPath: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/goals', component: { template: '<div />' } },
      { path: '/goals/g-1', component: { template: '<div />' } },
      { path: '/goals/g-2', component: { template: '<div />' } },
      { path: '/tasks', component: { template: '<div />' } },
      { path: '/routines', component: { template: '<div />' } },
      {
        path: '/settings',
        component: { template: '<div />' },
        meta: { shellScene: 'settings' },
      },
      {
        path: '/plugins/:pluginId/:page?',
        component: { template: '<div />' },
        meta: { shellSurface: 'business' },
      },
      {
        path: '/plugins/bodysense/body',
        component: { template: '<div />' },
        meta: { shellSurface: 'business', shellPluginTab: true },
      },
    ],
  });
  await router.push(initialPath);
  await router.isReady();

  const pluginEntries = ref([
    { id: 'bodysense.body:body', label: '身体', route: '/plugins/bodysense/body' },
  ]);
  let actions: ReturnType<typeof useShellRouterSync> | null = null;
  const Host = defineComponent({
    setup() {
      actions = useShellRouterSync();
      return () => h('div');
    },
  });

  return {
    pinia,
    router,
    store: useAppShellStore(),
    actions: () => actions!,
    mount: () =>
      mount(Host, {
        global: {
          plugins: [pinia, router, i18n],
          provide: { [PLUGIN_NAV_ENTRIES_KEY as symbol]: pluginEntries },
        },
      }),
  };
}

describe('useShellRouterSync startup restoration', () => {
  it('preserves a user-hidden Home panel across startup and reopens it on explicit navigation', async () => {
    const fixture = await mountRouterSync('/');
    fixture.store.closeRightPanel();

    const wrapper = fixture.mount();
    expect(fixture.store.rightPanelOpen).toBe(false);

    await fixture.router.push('/goals');
    expect(fixture.store.rightPanelOpen).toBe(true);
    expect(fixture.store.panelSurface).toBe('business');
    wrapper.unmount();
  });

  it('keeps the browser connection intent until the launcher mounts', async () => {
    const fixture = await mountRouterSync('/?ai=connect');
    fixture.store.openTab({ module: 'goal', route: '/goals', title: 'Goals', intent: 'deeplink' });
    const wrapper = fixture.mount();
    await flushPromises();
    expect(fixture.router.currentRoute.value.query.ai).toBe('connect');
    expect(fixture.store.activeTab?.route).toBe('/goals');
    wrapper.unmount();
  });

  it('preserves a hidden persisted business tab when startup restores its existing URL', async () => {
    const fixture = await mountRouterSync('/goals');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals',
      title: 'Goals',
      intent: 'deeplink',
    });
    fixture.store.closeRightPanel();

    const wrapper = fixture.mount();

    expect(fixture.store.rightPanelOpen).toBe(false);
    expect(fixture.store.activeTab?.route).toBe('/goals');
    wrapper.unmount();
  });

  it('keeps the Home surface visible by using viewport focus when a narrow layout cannot split', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
    const fixture = await mountRouterSync('/goals');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals',
      title: 'Goals',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/');

    expect(fixture.store.panelSurface).toBe('home');
    expect(fixture.store.layout).toBe('focus');
    expect(fixture.store.layoutReason).toBe('viewport');
    wrapper.unmount();
  });

  it('restores global user focus on business entry after a temporary viewport override', async () => {
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    fixture.store.setLayout('focus', 'user');
    fixture.store.setLayout('focus', 'viewport');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1400 });
    await fixture.router.push('/tasks');
    expect(fixture.store.layout).toBe('focus');
    expect(fixture.store.layoutReason).toBe('user');
    expect(fixture.store.layoutPreference).toBe('focus');
    wrapper.unmount();
  });

  it('preserves the form-owned dirty status after the user confirms hiding the panel', async () => {
    const fixture = await mountRouterSync('/goals');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals',
      title: 'Goals',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();
    fixture.store.setSurfaceStatus('dirty');
    confirmState.reset();
    const nativeConfirm = vi.fn(() => false);
    Object.defineProperty(window, 'confirm', { configurable: true, value: nativeConfirm });
    confirmState.setAnswer(true);

    await fixture.actions().closePanel();

    expect(confirmState.calls).toHaveLength(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(fixture.store.rightPanelOpen).toBe(false);
    expect(fixture.store.surfaceStatus).toBe('dirty');
    wrapper.unmount();
  });
});

describe('useShellRouterSync settings origin (Phase 0 / UI-007)', () => {
  it('saves the workspace origin when entering settings and restores it on return', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    const tab = fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'Goal 1',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/settings');

    expect(fixture.store.settingsOrigin).toEqual({
      route: '/goals/g-1',
      tabId: tab.tabId,
      panelSurface: 'business',
      layout: 'split',
      layoutReason: 'default',
    });

    await fixture.actions().returnFromSettings();

    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals/g-1');
    expect(fixture.store.activeTabId).toBe(tab.tabId);
    expect(fixture.store.settingsOrigin).toBeNull();
    wrapper.unmount();
  });

  it('returns to the active tab when settings were deep-linked (no origin)', async () => {
    const fixture = await mountRouterSync('/settings');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals',
      title: 'Goals',
      intent: 'capsule',
    });
    const wrapper = fixture.mount();

    await fixture.actions().returnFromSettings();

    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals');
    expect(fixture.store.activeTab?.route).toBe('/goals');
    wrapper.unmount();
  });

  it('returns deep-linked settings to Home without traversing external document history', async () => {
    const fixture = await mountRouterSync('/settings');
    const wrapper = fixture.mount();
    const back = vi.spyOn(fixture.router, 'back');
    const originalLength = window.history.length;
    Object.defineProperty(window.history, 'length', { configurable: true, value: 4 });
    try {
      expect(fixture.store.settingsOrigin).toBeNull();
      expect(fixture.store.activeTab).toBeUndefined();
      await fixture.actions().returnFromSettings();
      expect(fixture.router.currentRoute.value.fullPath).toBe('/');
      expect(back).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window.history, 'length', {
        configurable: true,
        value: originalLength,
      });
      wrapper.unmount();
    }
  });

  it('falls back to Home when the saved origin tab is gone', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    const tab = fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'Goal 1',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/settings');
    // 进入设置后原 Tab 被外部动作关闭 → origin 失效。
    fixture.store.closeTab(tab.tabId);

    await fixture.actions().returnFromSettings();

    expect(fixture.router.currentRoute.value.fullPath).toBe('/');
    expect(fixture.store.panelSurface).toBe('home');
    wrapper.unmount();
  });

  it('clears the origin when leaving settings back into a business route', async () => {
    const fixture = await mountRouterSync('/goals');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals',
      title: 'Goals',
      intent: 'capsule',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/settings');
    expect(fixture.store.settingsOrigin).not.toBeNull();

    // 浏览器 back / 直接导航离开设置 → afterEach 清除 origin。
    await fixture.router.push('/goals');
    expect(fixture.store.settingsOrigin).toBeNull();
    wrapper.unmount();
  });
});

describe('useShellRouterSync Phase 1 landing / deep-link semantics', () => {
  it('lands on the module list even when a detail tab already exists', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'Goals',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.actions().openModule('goal', '/goals');

    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals');
    expect(fixture.store.activeTab?.route).toBe('/goals');
    expect(fixture.store.tabs).toHaveLength(1); // landing 复用已有 Tab，不新建
    wrapper.unmount();
  });

  it('opens a new tab for a distinct deep-link route (multi-tab per module)', async () => {
    const fixture = await mountRouterSync('/tasks');
    const wrapper = fixture.mount();
    expect(fixture.store.tabs).toHaveLength(1); // startup 深链建 task Tab

    // 跨模块 deep-link：活动 task Tab 时打开 goal 详情 → 新开 goal Tab。
    await fixture.router.push('/goals/g-1');
    await nextTick();

    expect(fixture.store.tabs).toHaveLength(2);
    expect(fixture.store.activeTab?.route).toBe('/goals/g-1');
    expect(fixture.store.tabs.find((t) => t.module === 'task')).toBeDefined();
    wrapper.unmount();
  });

  it('reuses the existing tab for the same deep-link route', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    const tab = fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'Goals',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/goals/g-1');
    await nextTick();

    expect(fixture.store.tabs).toHaveLength(1);
    expect(fixture.store.activeTabId).toBe(tab.tabId);
    wrapper.unmount();
  });

  it('closes the candidate and retries the open after the tab-limit confirm', async () => {
    confirmState.reset();
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    for (let i = 0; i < MAX_BUSINESS_TABS - 1; i += 1) {
      fixture.store.openTab({
        module: 'note',
        route: `/repository?note=${i}`,
        title: `N${i}`,
        intent: 'deeplink',
      });
    }
    expect(fixture.store.tabs).toHaveLength(MAX_BUSINESS_TABS);

    const nativeConfirm = vi.fn(() => false);
    Object.defineProperty(window, 'confirm', { configurable: true, value: nativeConfirm });
    confirmState.setAnswer(true);
    await fixture.router.push('/goals/g-2');
    await flushPromises();
    await nextTick();

    expect(confirmState.calls).toHaveLength(1);
    expect(confirmState.calls[0]).toMatchObject({
      title: 'Tab limit reached',
      description: 'Tab limit reached — close "Goals" (least recently used) to open this?',
      confirmText: 'Confirm',
      cancelText: 'Cancel',
      variant: 'default',
    });
    expect(fixture.store.tabs).toHaveLength(MAX_BUSINESS_TABS);
    expect(fixture.store.tabs.some((tab) => tab.route === '/goals')).toBe(false);
    expect(fixture.store.activeTab?.route).toBe('/goals/g-2');
    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals/g-2');
    expect(nativeConfirm).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('rolls the URL back when the tab-limit confirm is cancelled (review P1)', async () => {
    confirmState.reset();
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    // 初始 startup 已有 1 个 goal Tab；再开满至 MAX_BUSINESS_TABS。
    for (let i = 0; i < MAX_BUSINESS_TABS - 1; i += 1) {
      fixture.store.openTab({
        module: 'note',
        route: `/repository?note=${i}`,
        title: `N${i}`,
        intent: 'deeplink',
      });
    }
    expect(fixture.store.tabs).toHaveLength(MAX_BUSINESS_TABS);

    const nativeConfirm = vi.fn(() => false);
    Object.defineProperty(window, 'confirm', { configurable: true, value: nativeConfirm });
    confirmState.setAnswer(false);
    await fixture.router.push('/goals/g-2');
    // afterEach 内的回滚 replace 是异步发起的，等待其导航完成。
    await flushPromises();
    await nextTick();
    await flushPromises();

    // 取消：不创建 Tab，URL 回滚到进入前 → URL/Tab/对象保持一致。
    expect(confirmState.calls).toHaveLength(1);
    expect(fixture.store.tabs).toHaveLength(MAX_BUSINESS_TABS);
    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals');
    expect(nativeConfirm).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('restores the business origin surface after returning from settings (review P1)', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'Goal 1',
      intent: 'deeplink',
    });
    const wrapper = fixture.mount();

    await fixture.router.push('/settings');
    expect(fixture.store.settingsOrigin?.panelSurface).toBe('business');

    await fixture.actions().returnFromSettings();

    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals/g-1');
    expect(fixture.store.panelSurface).toBe('business');
    wrapper.unmount();
  });
});

describe('keyboard module activation', () => {
  it('restores the most recently used detail without rewriting either tab', async () => {
    const fixture = await mountRouterSync('/tasks');
    const wrapper = fixture.mount();
    const first = fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-1',
      title: 'First',
      intent: 'deeplink',
    });
    const second = fixture.store.openTab({
      module: 'goal',
      route: '/goals/g-2',
      title: 'Second',
      intent: 'deeplink',
    });
    fixture.store.tabs.find((tab) => tab.id === first.tabId)!.lastActiveAt = 10;
    fixture.store.tabs.find((tab) => tab.id === second.tabId)!.lastActiveAt = 20;
    await fixture.actions().activateOrOpenModule('goal', '/goals');
    expect(fixture.router.currentRoute.value.fullPath).toBe('/goals/g-2');
    expect(fixture.store.activeTabId).toBe(second.tabId);
    expect(fixture.store.tabs.find((tab) => tab.id === first.tabId)?.route).toBe('/goals/g-1');
    wrapper.unmount();
  });
});

describe('module tab titles follow the active locale', () => {
  it('retranslates an already-open module tab when switching en-US -> zh-CN', async () => {
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    const tab = fixture.store.tabs[0]!;

    expect(tab.titleSource).toBe('module');
    expect(tab.titleKey).toBe('nav.capsule.goal');
    expect(resolveTabTitle(tab, translate)).toBe('Goals');

    await setI18nLocale('zh-CN');
    await nextTick();

    expect(resolveTabTitle(fixture.store.tabs[0]!, translate)).toBe('目标');
    wrapper.unmount();
  });

  it('retranslates an already-open module tab when switching zh-CN -> en-US', async () => {
    await setI18nLocale('zh-CN');
    const fixture = await mountRouterSync('/tasks');
    const wrapper = fixture.mount();
    expect(resolveTabTitle(fixture.store.tabs[0]!, translate)).toBe('任务');

    await setI18nLocale('en-US');
    await nextTick();

    expect(resolveTabTitle(fixture.store.tabs[0]!, translate)).toBe('Tasks');
    wrapper.unmount();
  });

  it('keeps a deep-linked tab in the preference locale when startup opens it before hydration', async () => {
    // restoreStartupRoute() opens the tab during setup, before async preferences load.
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    expect(resolveTabTitle(fixture.store.tabs[0]!, translate)).toBe('Goals');

    await setI18nLocale('zh-CN');
    await nextTick();

    expect(resolveTabTitle(fixture.store.tabs[0]!, translate)).toBe('目标');
    wrapper.unmount();
  });

  it('never rewrites an object-owned data title when the locale changes', async () => {
    const fixture = await mountRouterSync('/goals/g-1');
    const wrapper = fixture.mount();
    fixture.store.setActiveTabTitle('提升英语');
    const tab = fixture.store.tabs[0]!;

    expect(tab.titleSource).toBe('object');
    expect(tab.titleKey).toBeUndefined();

    await setI18nLocale('zh-CN');
    await nextTick();

    expect(tab.title).toBe('提升英语');
    expect(tab.titleKey).toBeUndefined();
    expect(resolveTabTitle(tab, translate)).toBe('提升英语');
    wrapper.unmount();
  });

  it('uses the current-locale title in the tab-limit confirmation', async () => {
    confirmState.reset();
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    for (let i = 0; i < MAX_BUSINESS_TABS - 1; i += 1) {
      fixture.store.openTab({
        module: 'note',
        route: `/repository?note=${i}`,
        title: `N${i}`,
        intent: 'deeplink',
      });
    }

    await setI18nLocale('zh-CN');
    await nextTick();
    confirmState.setAnswer(true);

    await fixture.router.push('/goals/g-2');
    await flushPromises();
    await nextTick();

    expect(confirmState.calls[0]).toMatchObject({
      description: expect.stringContaining('「目标」'),
    });
    wrapper.unmount();
  });
});

describe('useShellRouterSync host business surfaces', () => {
  it('opens a real labeled plugin tab, reuses it, and closes it normally', async () => {
    const { store, router, actions, mount: mountHost } = await mountRouterSync('/goals');
    const wrapper = mountHost();
    await flushPromises();
    await actions().openSurfaceRoute('/plugins/bodysense/body');
    await flushPromises();
    const tab = store.activeTab!;
    expect(tab).toMatchObject({
      module: 'plugin:/plugins/bodysense/body',
      title: '身体',
      route: '/plugins/bodysense/body',
    });
    expect(store.tabs).toHaveLength(2);
    await actions().openSurfaceRoute('/plugins/bodysense/body');
    expect(store.tabs).toHaveLength(2);
    store.sanitizeLegacyTabs();
    expect(store.tabs.find((item) => item.id === tab.id)?.title).toBe('身体');
    await actions().closeTab(tab.id);
    expect(router.currentRoute.value.path).toBe('/goals');
    expect(store.tabs).toHaveLength(1);
    wrapper.unmount();
  });

  it('reveals the business surface for a declared host route without creating a Tab', async () => {
    const { store, router, mount: mountHost } = await mountRouterSync('/');
    const wrapper = mountHost();
    await flushPromises();
    store.closeRightPanel();
    expect(store.rightPanelOpen).toBe(false);

    await router.push('/plugins/demo.body/body');
    await flushPromises();

    expect(store.rightPanelOpen).toBe(true);
    expect(store.panelSurface).toBe('business');
    expect(store.tabs).toEqual([]);
    wrapper.unmount();
  });

  it('reveals an already-open host surface without a second navigation', async () => {
    const { store, router, actions, mount: mountHost } = await mountRouterSync('/');
    const wrapper = mountHost();
    await flushPromises();
    await router.push('/plugins/demo.body/body');
    await flushPromises();
    store.closeRightPanel();
    expect(store.rightPanelOpen).toBe(false);

    await actions().openSurfaceRoute('/plugins/demo.body/body');

    expect(store.rightPanelOpen).toBe(true);
    expect(store.panelSurface).toBe('business');
    wrapper.unmount();
  });
});

describe('bulk business panel closing', () => {
  async function fixtureWithTabs() {
    const fixture = await mountRouterSync('/goals');
    const wrapper = fixture.mount();
    const goalTabId = fixture.store.activeTabId!;
    const task = fixture.store.openTab({
      module: 'task',
      route: '/tasks',
      title: 'Tasks',
      intent: 'deeplink',
    });
    fixture.store.activateTab(goalTabId);
    confirmState.reset();
    return { ...fixture, wrapper, goalTabId, taskTabId: task.tabId };
  }

  it('closes all business tabs and navigates to Home', async () => {
    const f = await fixtureWithTabs();
    await f.actions().closeAllTabs();
    expect(f.store.tabs).toEqual([]);
    expect(f.store.panelSurface).toBe('home');
    expect(f.router.currentRoute.value.fullPath).toBe('/');
    f.wrapper.unmount();
  });

  it('keeps the context-clicked background tab and synchronizes its route', async () => {
    const f = await fixtureWithTabs();
    await f.actions().closeOtherTabs(f.taskTabId);
    expect(f.store.tabs.map((tab) => tab.id)).toEqual([f.taskTabId]);
    expect(f.store.activeTabId).toBe(f.taskTabId);
    expect(f.router.currentRoute.value.fullPath).toBe('/tasks');
    f.wrapper.unmount();
  });

  it.each(['all', 'others'])(
    'preserves tabs and route when dirty navigation is cancelled: %s',
    async (action) => {
      const f = await fixtureWithTabs();
      f.store.setSurfaceStatus('dirty');
      if (action === 'all') await f.actions().closeAllTabs();
      else await f.actions().closeOtherTabs(f.taskTabId);
      expect(confirmState.calls).toHaveLength(1);
      expect(f.store.tabs).toHaveLength(2);
      expect(f.store.activeTabId).toBe(f.goalTabId);
      expect(f.router.currentRoute.value.fullPath).toBe('/goals');
      f.wrapper.unmount();
    },
  );

  it('closes all tabs after one accepted dirty confirmation', async () => {
    const f = await fixtureWithTabs();
    f.store.setSurfaceStatus('dirty');
    confirmState.setAnswer(true);
    await f.actions().closeAllTabs();
    expect(confirmState.calls).toHaveLength(1);
    expect(f.store.tabs).toHaveLength(0);
    expect(f.router.currentRoute.value.fullPath).toBe('/');
    f.wrapper.unmount();
  });

  it('keeps tabs and route while the business surface is controlled', async () => {
    const f = await fixtureWithTabs();
    const version = f.store.claimBusinessControl('test-owner', '/goals');
    await f.actions().closeAllTabs();
    await f.actions().closeOtherTabs(f.taskTabId);
    await f.actions().closeOtherTabs(f.goalTabId);
    expect(f.store.tabs).toHaveLength(2);
    expect(f.router.currentRoute.value.fullPath).toBe('/goals');
    f.store.releaseBusinessControl('test-owner', version);
    f.wrapper.unmount();
  });

  it('preserves the current dirty form when only background tabs are closed', async () => {
    const f = await fixtureWithTabs();
    f.store.setSurfaceStatus('dirty');
    await f.actions().closeOtherTabs(f.goalTabId);
    expect(confirmState.calls).toHaveLength(0);
    expect(f.store.tabs.map((tab) => tab.id)).toEqual([f.goalTabId]);
    expect(f.store.surfaceStatus).toBe('dirty');
    f.wrapper.unmount();
  });

  it('closes background tabs while already on Home', async () => {
    const f = await fixtureWithTabs();
    await f.actions().goHome();
    await f.actions().closeAllTabs();
    expect(f.store.tabs).toHaveLength(0);
    expect(f.router.currentRoute.value.fullPath).toBe('/');
    f.wrapper.unmount();
  });
});
