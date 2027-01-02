/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { defineComponent, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAccountStore, useAuthenticationStore } from '@memoflow/account-ui';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import { createAccountUiHost } from '../../di/account-ui-host';
import { ACCOUNT_UI_HOST_KEY } from '@memoflow/account-ui/host';
import { createSettingUiHost } from '../../di/setting-ui-host';
import { SETTING_UI_HOST_KEY } from '@memoflow/setting-ui/host';
import ShellHost from './ShellHost.vue';
import {
  MOBILE_SECTION_QUERY_KEY,
  MOBILE_SHELL_SECTIONS,
  isMobileKeyboardOpen,
  isTextEntryElement,
  resolveMobileSection,
  shouldNavigateMobileSection,
  shouldNavigateMobileSectionTap,
  withoutMobileSectionQuery,
} from './shell-fork';
import {
  capsuleBadgeToneClass,
  formatMobileCapsuleCount,
  isMobileBusinessRoot,
  isShellUtilityCapsule,
  resolveMobileCapsuleActiveId,
  resolveMobileCapsuleBadge,
  resolveMobileCapsuleNavigation,
} from './mobile-business-home';
import { MODULE_TITLE_KEYS, useAppShellStore } from './useAppShellStore';
import {
  ACCOUNT_SERVICE_KEY,
  DESKTOP_SYNC_STATUS_SERVICE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  LOGOUT_HANDLER_KEY,
} from '../../di/keys';

const hostState = vi.hoisted(() => ({ desktop: false }));
/** Host seam for the account surfaces mounted on 「我」 (profile editor dialog). */
const accountServiceStub = {
  getMyProfile: vi.fn().mockResolvedValue({
    ok: true,
    data: {
      account: {
        id: 'account-1',
        status: 'Active',
        profile: {
          nickname: 'Mobile User',
          realName: null,
          avatarUrl: null,
          bio: null,
          gender: 'Unspecified',
          birthday: null,
        },
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      },
      cloudIdentity: null,
    },
  }),
  updateMyProfile: vi.fn(),
  closeAccount: vi.fn(),
};
const confirmState = vi.hoisted(() => ({
  calls: [] as unknown[],
  answer: false,
  call(options: unknown): Promise<boolean> {
    confirmState.calls.push(options);
    return Promise.resolve(confirmState.answer);
  },
}));
/** 胶囊计数的可编排来源（切片 3：0 / 9 / 99 / 99+ 形态）。 */
const badgeState = vi.hoisted(() => ({
  goal: 0,
  task: 0,
  routine: 0,
  schedule: 0,
  knowledge: 0,
  notification: 0,
}));

vi.mock('../../shared/utils/desktop-auth-recovery', () => ({
  hasDesktopAuthApi: () => hostState.desktop,
  getDesktopAuthApi: () => (hostState.desktop ? {} : null),
}));

// The leave protocol asks for confirmation through the shared `useConfirm`
// singleton; the refusal test drives that answer directly.
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: unknown) => confirmState.call(options),
  };
});

vi.mock('vue-sonner', () => ({
  toast: { info: vi.fn() },
}));

// The fork decision is what this spec owns; the desktop shell has its own spec.
vi.mock('./AppShell.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue');
  return {
    default: define({
      name: 'AppShell',
      render: () => render('div', { 'data-testid': 'desktop-shell-probe' }),
    }),
  };
});

// The business Home root renders the real TodayOverviewPanel; the shell spec
// owns the capsule bar and the routing, not the overview widgets.
vi.mock('./TodayOverviewPanel.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue');
  return {
    default: define({
      name: 'TodayOverviewPanel',
      props: { active: { type: Boolean, default: false } },
      emits: ['open-route'],
      render: () => render('div', { 'data-testid': 'today-overview-probe' }),
    }),
  };
});

// Capsule counts come from the module data sources; the shell spec drives them
// explicitly so the 0 / 9 / 99 / 99+ shapes are deterministic.
vi.mock('./useCapsuleBadgeCounts', async () => {
  const { computed } = await import('vue');
  return {
    useCapsuleBadgeCounts: () => ({
      goal: computed(() => badgeState.goal),
      task: computed(() => badgeState.task),
      routine: computed(() => badgeState.routine),
      schedule: computed(() => badgeState.schedule),
      knowledge: computed(() => badgeState.knowledge),
    }),
  };
});

vi.mock('@memoflow/notification-ui', async (importOriginal) => {
  const { computed } = await import('vue');
  const actual = await importOriginal<typeof import('@memoflow/notification-ui')>();
  return {
    ...actual,
    useNotificationAttentionQuery: () => ({
      attentionCount: computed(() => badgeState.notification),
    }),
  };
});

installShellTestCleanup();
const accountHost = createAccountUiHost();
config.global.provide = {
  ...(config.global.provide ?? {}),
  [SETTING_UI_HOST_KEY as symbol]: createSettingUiHost(),
};

const GoalProbe = defineComponent({
  name: 'GoalProbe',
  render: () =>
    h('div', [
      h('div', { 'data-testid': 'goal-route-probe' }),
      h('input', { 'data-testid': 'text-entry-probe', type: 'text' }),
    ]),
});

/**
 * A text-entry probe inside the business route: the keyboard-collapse test
 * focuses its input and shrinks the visual viewport, mirroring a soft keyboard
 * with `adjustResize`.
 */
const TextEntryProbe = defineComponent({
  name: 'TextEntryProbe',
  render: () =>
    h('div', [
      h('div', { 'data-testid': 'root-route-probe' }),
      h('input', { 'data-testid': 'text-entry-probe', type: 'text' }),
    ]),
});

const TaskProbe = defineComponent({
  name: 'TaskProbe',
  render: () => h('div', { 'data-testid': 'task-route-probe' }),
});

const TaskDetailProbe = defineComponent({
  name: 'TaskDetailProbe',
  render: () => h('div', { 'data-testid': 'task-detail-probe' }),
});

/**
 * 「我」页的设置入口复用既有 UserSettingsView（own header row + close event），
 * 这里用与 AppShell.spec 相同的 seam 替身，由 close 事件驱动关闭。
 */
const UserSettingsViewStub = defineComponent({
  name: 'UserSettingsView',
  props: {
    initialTab: { type: String, default: undefined },
  },
  emits: ['close'],
  setup(_props, { emit }) {
    return () =>
      h('div', { 'data-testid': 'user-settings-view-stub' }, [
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'user-settings-view-return',
            onClick: () => emit('close'),
          },
          'Back',
        ),
      ]);
  },
});

const AccountProfileEditorDialogStub = defineComponent({
  name: 'AccountProfileEditorDialog',
  props: { open: { type: Boolean, default: false } },
  emits: ['update:open'],
  setup(props, { emit }) {
    return () =>
      props.open
        ? h('div', { 'data-testid': 'account-profile-editor-probe' }, [
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'account-profile-editor-close',
                onClick: () => emit('update:open', false),
              },
              'Close',
            ),
          ])
        : null;
  },
});

/** The capsule buttons themselves (the corner badges share the `mobile-capsule-` prefix). */
function capsuleButtons(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll(
    '[data-testid^="mobile-capsule-"]:not([data-testid="mobile-capsule-badge"])',
  );
}

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function installVisualViewport(initial: { height: number; offsetTop?: number }): {
  set: (height: number, offsetTop?: number) => void;
  restore: () => void;
} {
  const target = new EventTarget();
  const state = { height: initial.height, offsetTop: initial.offsetTop ?? 0 };
  const viewport = {
    get height() {
      return state.height;
    },
    get offsetTop() {
      return state.offsetTop;
    },
    width: 360,
    scale: 1,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  const descriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  return {
    set(height: number, offsetTop = 0) {
      state.height = height;
      state.offsetTop = offsetTop;
      target.dispatchEvent(new Event('resize'));
    },
    restore() {
      if (descriptor) Object.defineProperty(window, 'visualViewport', descriptor);
      else Reflect.deleteProperty(window, 'visualViewport');
    },
  };
}

/** 窄屏壳用到的文案；其余键缺失时 vue-i18n 回退到键名，不影响断言。 */
const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: {
    'zh-CN': {
      common: { confirm: '确认', cancel: '取消' },
      nav: {
        capsule: {
          goal: '目标',
          task: '任务',
          routine: '例行',
          note: '知识库',
          notification: '通知',
        },
        schedule: '日程',
      },
      shell: {
        moduleNav: '模块导航',
        moduleWithCount: '{name}，{count} 项',
        mobile: {
          nav: { label: '主导航', me: '我', business: '业务' },
        },
        panel: {
          busyTransitionHint: '正在处理，请稍候',
          dirtyTransitionConfirmTitle: '确认离开？',
          dirtyTransitionConfirm: '当前有未保存的修改。',
        },
      },
    },
  },
});

async function mountHost(
  initialPath = '/',
  seed?: () => void,
  options?: {
    attachTo?: Element;
    logoutHandler?: () => Promise<void>;
  },
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  seed?.();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: TextEntryProbe },
      { path: '/goals', component: GoalProbe },
      { path: '/tasks', component: TaskProbe },
      { path: '/tasks/:id', component: TaskDetailProbe },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(ShellHost, {
    attachTo: options?.attachTo,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
        [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
        ...(options?.logoutHandler
          ? { [LOGOUT_HANDLER_KEY as symbol]: options.logoutHandler }
          : {}),
      },
      stubs: {
        UserSettingsView: UserSettingsViewStub,
        AccountProfileEditorDialog: AccountProfileEditorDialogStub,
      },
    },
  });
  await flushPromises();
  return { wrapper, router, store: useAppShellStore() };
}

/**
 * Mount the shell the way the app does: the root `<router-view>` renders the
 * shell route, whose children are the module routes. This keeps the nested
 * `<router-view>` depth identical to production (the business home renders the
 * *child* route, never the shell route again).
 */
async function mountAppShaped(initialPath = '/') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: ShellHost,
        children: [
          { path: '', component: TextEntryProbe },
          { path: 'goals', component: GoalProbe },
          { path: 'tasks', component: TaskProbe },
          { path: 'tasks/:id', component: TaskDetailProbe },
        ],
      },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(
    defineComponent({
      name: 'AppRoot',
      render: () => h(RouterView),
    }),
    {
      global: {
        plugins: [pinia, router, i18n],
        provide: {
          [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
          [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
        },
        stubs: {
          UserSettingsView: UserSettingsViewStub,
          AccountProfileEditorDialog: AccountProfileEditorDialogStub,
        },
      },
    },
  );
  await flushPromises();
  return { wrapper, router, store: useAppShellStore() };
}

beforeEach(() => {
  confirmState.calls.length = 0;
  confirmState.answer = false;
  hostState.desktop = false;
  badgeState.goal = 0;
  badgeState.task = 0;
  badgeState.routine = 0;
  badgeState.schedule = 0;
  badgeState.knowledge = 0;
  badgeState.notification = 0;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
});

describe('ShellHost narrow-screen fork', () => {
  it.each([
    [767, 'mobile'],
    [768, 'desktop'],
    [800, 'desktop'],
    [1024, 'desktop'],
    [1280, 'desktop'],
  ])('selects %ipx web viewport → %s shell', async (width, expected) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(expected === 'mobile');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(
      expected === 'desktop',
    );
  });

  it('keeps the desktop shell at every width in Electron', async () => {
    hostState.desktop = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);
  });

  it('never mounts desktop controls or restores persisted tabs on the mobile shell', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    const { wrapper, router, store } = await mountHost('/', () => {
      const seeded = useAppShellStore();
      seeded.openTab({
        module: 'goal',
        route: '/goals',
        title: 'Goals',
        titleKey: MODULE_TITLE_KEYS.goal,
        intent: 'deeplink',
      });
    });
    // The URL keeps the business deep link instead of being rewritten to the tab.
    await router.push('/goals');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(store.tabs).toHaveLength(1);
    expect(store.activeTab?.route).toBe('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);

    // Regression lock: no desktop chrome may leak into the mobile shell.
    for (const testId of [
      'window-header',
      'window-header-drag-surface',
      'shell-primary-capsules',
      'shell-utility-capsules',
      'shell-right-panel-toggle',
      'shell-account-card',
      'business-panel',
      'business-panel-focus-toggle',
    ]) {
      expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(false);
    }
    // 2027-01: the 我 / 业务 bottom bar is hidden (not rendered); the top row carries
    // the Home entry and the avatar popover trigger instead.
    expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-home-entry"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-account-trigger"]').exists()).toBe(true);
  });

  it('derives the selected section from the committed URL', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const me = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(me.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'me',
    );
    // Issue #1986: the AI section is gone; a legacy `?section=ai` URL resolves
    // to business instead of a hidden AI entry.
    const legacyAi = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(
      legacyAi.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section'),
    ).toBe('business');
    expect(legacyAi.wrapper.find('[data-testid="mobile-ai-guide"]').exists()).toBe(false);
    const home = await mountHost('/');
    expect(home.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
  });

  it('keeps the business URL when the viewport narrows into the mobile shell', async () => {
    const { wrapper, router } = await mountHost('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.fullPath).toBe('/goals');
  });

  it('strips the mobile section query when the viewport widens back to desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBe('me');

    setViewport(1280);
    await nextTick();
    await flushPromises();

    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(router.currentRoute.value.path).toBe('/');
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBeUndefined();
  });

  it('defers the shell swap while an edit is still dirty', async () => {
    const { wrapper, store } = await mountHost('/goals');
    store.setSurfaceStatus('dirty');
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);

    store.setSurfaceStatus('clean');
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
  });
});

/** Wait for the shell's rAF-throttled keyboard sync to run. */
async function settleKeyboard(): Promise<void> {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await nextTick();
  await flushPromises();
}

describe('MobileShell slice 2 — two-entry bottom bar', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('keeps the 我 / 业务 bar code and route but does not render the bar (2027-01)', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    // 2027-01: the bottom bar is hidden by not rendering it; the component code,
    // the 我 / 业务 order and the `?section=me` route all stay for a later restore.
    expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);
    expect(MOBILE_SHELL_SECTIONS).toEqual(['me', 'business']);
    // The route still mounts the 「我」 page.
    expect(wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(true);
    // The bar markup (two equal halves, 56px, 22px icon over a 12px label) is retained.
    const shellSource = readFileSync(resolve(__dirname, '../shell/MobileShell.vue'), 'utf8');
    expect(shellSource).toContain('data-testid="mobile-bottom-nav"');
    expect(shellSource).toContain(
      'class="grid shrink-0 grid-cols-2 border-t border-border bg-background"',
    );
    expect(shellSource).toContain(':data-testid="`mobile-tab-${item}`"');
    expect(shellSource).toContain('h-[22px] w-[22px]');
    expect(shellSource).toContain('const MOBILE_BOTTOM_NAV_VISIBLE = false;');
    // Safe-area insets are still applied exactly once by the shell. With the bar
    // hidden, the content region takes both the top and the bottom inset.
    expect(shellSource.match(/env\(safe-area-inset-top, 0px\)/g)).toHaveLength(2);
    expect(shellSource.match(/env\(safe-area-inset-bottom, 0px\)/g)).toHaveLength(2);
    expect(shellSource).toContain("paddingTop: 'env(safe-area-inset-top, 0px)'");
    expect(shellSource).toContain("paddingBottom: 'env(safe-area-inset-bottom, 0px)'");
    expect(shellSource).not.toContain('env(safe-area-inset-left');
    expect(shellSource).not.toContain('env(safe-area-inset-right');
  });

  it('follows the committed URL for every section and falls back to business on module deep links', async () => {
    const { wrapper, router } = await mountHost('/');
    const section = (): string | undefined =>
      wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section');

    expect(section()).toBe('business');

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    await flushPromises();
    expect(section()).toBe('me');
    expect(wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(true);

    // Legacy AI section URLs resolve to business (Issue #1986).
    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    await flushPromises();
    expect(section()).toBe('business');
    expect(wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);

    await router.push('/goals');
    await flushPromises();
    expect(section()).toBe('business');
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);
  });

  it('asks once for an approved dirty section switch through the Home entry', async () => {
    confirmState.answer = true;
    const { wrapper, router, store } = await mountHost('/goals');
    store.setSurfaceStatus('dirty');
    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(1);
    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('returns to the overview with replace and never stacks history entries', async () => {
    const { wrapper, router } = await mountHost('/goals');
    const history = router.options.history;
    const push = vi.spyOn(history, 'push');
    const replace = vi.spyOn(history, 'replace');

    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalled();

    // Pressing the selected home entry again is a no-op.
    const navigate = vi.spyOn(router, 'replace');
    const homeEntry = wrapper.get('[data-testid="mobile-home-entry"]');
    await homeEntry.trigger('click');
    await homeEntry.trigger('click');
    await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('keeps one mounted page at a time — the previous route is swapped, not cached', async () => {
    const { wrapper, router } = await mountHost('/');
    // The business root mounts the Home root panel, not the route component.
    expect(wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="text-entry-probe"]').exists()).toBe(false);

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    await flushPromises();
    // Same root route, different section: 「我」 mounts exactly one content view
    // and no KeepAlive copies exist in the shell.
    expect(wrapper.findAll('[data-testid="mobile-shell-content"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="mobile-me-page"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(false);
  });

  it('does not change URL, selection or the in-progress edit when the leave check refuses', async () => {
    confirmState.calls.length = 0;
    confirmState.answer = false;
    // The narrow business shell declares its own business surface, so the leave
    // protocol gates a dirty module page even without a desktop BusinessTab.
    const { wrapper, router, store } = await mountHost('/goals');
    const input = wrapper.get('[data-testid="text-entry-probe"]');
    (input.element as HTMLInputElement).value = 'draft in progress';
    store.setSurfaceStatus('dirty');

    // A dirty surface refuses to leave unless the user confirms; declining the
    // confirmation must leave the committed URL, the selection and the draft
    // exactly as they were.
    const before = router.currentRoute.value.fullPath;
    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();

    expect(confirmState.calls).toHaveLength(1);
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(
      (wrapper.get('[data-testid="text-entry-probe"]').element as HTMLInputElement).value,
    ).toBe('draft in progress');
    expect(store.surfaceStatus).toBe('dirty');
    expect(store.businessControl).toBeNull();

    // A busy surface is refused outright (no confirmation dialog), and the
    // committed URL still does not move.
    confirmState.calls.length = 0;
    store.setSurfaceStatus('busy');
    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(0);
    expect(router.currentRoute.value.fullPath).toBe(before);
  });

  it('hides the bottom bar by not rendering it, while the shell keeps its keyboard flag', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    const viewport = installVisualViewport({ height: 800 });
    try {
      const { wrapper } = await mountHost('/goals', undefined, { attachTo: document.body });
      // 2027-01: the bar code and keyboard-collapse logic stay in MobileShell for a
      // later restore, but the bar itself is not rendered at all right now.
      expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);
      const shell = wrapper.get('[data-testid="mobile-shell"]');
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');

      const input = wrapper.get('[data-testid="text-entry-probe"]');
      (input.element as HTMLInputElement).focus();
      expect(document.activeElement).toBe(input.element);
      viewport.set(480);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('true');
      expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);

      viewport.set(800);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);

      // Focusing a non-text control or a viewport that did not shrink never
      // collapses the bar.
      (input.element as HTMLInputElement).blur();
      const button = document.createElement('button');
      document.body.appendChild(button);
      button.focus();
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      button.remove();
    } finally {
      viewport.restore();
    }
  });
});

describe('MobileBusinessHome slice 3 — six capsules, counts and module routing', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('renders the six registered capsules in navigation order with the shared count basis', async () => {
    badgeState.goal = 0;
    badgeState.task = 9;
    badgeState.routine = 99;
    badgeState.schedule = 100;
    badgeState.knowledge = 3;
    badgeState.notification = 7;
    const { wrapper } = await mountHost('/');
    const capsules = capsuleButtons(wrapper);
    expect(capsules.map((entry) => entry.attributes('data-testid'))).toEqual([
      'mobile-capsule-goal',
      'mobile-capsule-task',
      'mobile-capsule-routine',
      'mobile-capsule-note',
      'mobile-capsule-schedule',
      'mobile-capsule-notification',
    ]);
  });

  it('keeps the compact stat row: Home left, avatar right, corner badges and grouped capsules', async () => {
    badgeState.goal = 11;
    badgeState.task = 4;
    badgeState.routine = 3;
    badgeState.knowledge = 0;
    badgeState.schedule = 7;
    badgeState.notification = 20;
    const { wrapper } = await mountHost('/');
    const header = wrapper.get('[data-testid="mobile-business-header"]');
    const nav = wrapper.get('[data-testid="mobile-business-capsules"]');
    // Header row: above scrolled content (relative z-20 + isolate), Home + capsules + avatar.
    expect(header.classes()).toContain('relative');
    expect(header.classes()).toContain('z-20');
    expect(header.classes()).toContain('isolate');
    expect(nav.classes()).toContain('overflow-x-auto');
    expect(nav.classes()).toContain('gap-1');
    expect(nav.classes()).toContain('min-w-0');
    expect(nav.classes()).toContain('flex-1');
    expect(wrapper.get('[data-testid="mobile-home-entry"]').find('svg').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-account-trigger"]').exists()).toBe(true);

    const capsules = capsuleButtons(wrapper);
    // 知识（note）与日程（schedule）之间有一条分隔线：与胶囊同为 nav 的直接子节点，
    // 位于 note 与 schedule 之间（happy-dom 下 keyed 列表的子节点 DOM 顺序不保证，
    // 所以用结构断言：唯一一条、在 nav 内、aria-hidden）。
    const divider = wrapper.get('[data-testid="mobile-business-header-divider"]');
    expect(nav.element.contains(divider.element)).toBe(true);
    expect(divider.element.parentElement?.getAttribute('data-testid')).toBe(
      'mobile-business-capsules',
    );
    expect(divider.attributes('aria-hidden')).toBe('true');
    expect(wrapper.findAll('[data-testid="mobile-business-header-divider"]')).toHaveLength(1);
    // The divider belongs to the note→schedule boundary: it carries that key.
    expect(divider.attributes('data-divider-before')).toBe('note');

    for (const capsule of capsules) {
      // Compact icon-led capsule: 36×32, icon 18, digits in the top-right corner.
      expect(capsule.classes()).toContain('h-9');
      expect(capsule.classes()).toContain('w-8');
      expect(capsule.classes()).toContain('shrink-0');
      expect(capsule.find('svg').classes()).toContain('size-[18px]');
      const badge = capsule.get('[data-testid="mobile-capsule-badge"]');
      expect(badge.classes()).toContain('absolute');
      expect(badge.classes()).toContain('top-0');
      expect(badge.classes()).toContain('right-0');
      expect(badge.classes()).toContain('tabular-nums');
    }

    // Badge tier colors follow the desktop CapsuleCountBadge ramp:
    // 0 muted · 1–3 success · 4–6 primary · 7–9 warning · ≥10 destructive.
    const bg = (id: string) => wrapper.get(`[data-testid="mobile-capsule-${id}"]`);
    expect(bg('goal').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-destructive',
    );
    expect(bg('task').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-primary',
    );
    expect(bg('routine').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-success',
    );
    expect(bg('note').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-muted-foreground',
    );
    expect(bg('schedule').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-warning',
    );
    expect(bg('notification').get('[data-testid="mobile-capsule-badge"]').classes()).toContain(
      'text-destructive',
    );
  });

  it('swaps the Home root for a single module router view in the same position', async () => {
    const { wrapper, router } = await mountAppShaped('/');
    // The business root shows the overview panel, not the route component.
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="root-route-probe"]').exists()).toBe(false);
    // #1690: the mobile knowledge entry is hidden from the business home.
    expect(wrapper.find('[data-testid="mobile-knowledge-entry"]').exists()).toBe(false);

    await router.push('/goals');
    await flushPromises();
    // Inside a module the same position holds exactly one router view.
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="goal-route-probe"]')).toHaveLength(1);
  });

  it('pushes from Home, replaces between modules and never stacks the same route twice', async () => {
    const { wrapper, router } = await mountHost('/');
    const push = vi.spyOn(router, 'push');
    const replace = vi.spyOn(router, 'replace');

    // Home → module is a push.
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();

    // Module → module is a replace: the previous module is not kept in history.
    push.mockClear();
    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');
    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();

    // The same route again never pushes a duplicate entry.
    push.mockClear();
    replace.mockClear();
    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/tasks');
  });

  it('keeps the back path correct: 目标 → 任务 → 详情 → 返回', async () => {
    const { wrapper, router } = await mountHost('/');
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');

    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');

    // A module detail is pushed by the module itself.
    await router.push('/tasks/7');
    await flushPromises();
    expect(wrapper.find('[data-testid="task-detail-probe"]').exists()).toBe(true);

    router.back();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');

    router.back();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
  });

  it('highlights the current module including details and never mis-selects Home', async () => {
    const { wrapper, router } = await mountHost('/');
    const activeIds = (): string[] =>
      wrapper
        .findAll('[data-mobile-capsule-active="true"]')
        .map((entry) => entry.attributes('data-testid'));
    expect(activeIds()).toEqual([]);

    await router.push('/goals');
    await flushPromises();
    expect(activeIds()).toEqual(['mobile-capsule-goal']);

    await router.push('/goals/7');
    await flushPromises();
    expect(activeIds()).toEqual(['mobile-capsule-goal']);
    expect(wrapper.get('[data-testid="mobile-capsule-goal"]').attributes('aria-current')).toBe(
      'page',
    );
  });

  it('returns to the business Home from the Home entry and marks it current only at the root', async () => {
    const { wrapper, router } = await mountHost('/goals');
    const replace = vi.spyOn(router, 'replace');
    const homeEntry = wrapper.get('[data-testid="mobile-home-entry"]');
    expect(homeEntry.attributes('aria-current')).toBeUndefined();
    await homeEntry.trigger('click');
    await flushPromises();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-home-entry"]').attributes('aria-current')).toBe(
      'page',
    );

    // Already at the business root: pressing it again changes nothing.
    replace.mockClear();
    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/');
  });

  it('keeps no tab state across leaving and re-entering the business section', async () => {
    const { wrapper, router, store } = await mountHost('/');
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');
    expect(store.tabs).toHaveLength(0);
    expect(store.activeTabId).toBeNull();

    // 「我」 is no longer reachable from a tab bar but its route still mounts the page.
    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(true);
    await router.push('/goals');
    await flushPromises();
    await wrapper.get('[data-testid="mobile-home-entry"]').trigger('click');
    await flushPromises();

    // Re-entering the business section starts from the Home root, with no
    // restored tab and no restored module page.
    expect(router.currentRoute.value.path).toBe('/');
    expect(store.tabs).toHaveLength(0);
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(false);
  });
});

describe('MobileBusinessHome stat row — avatar popover replaces the 我 tab entries (2027-01)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    confirmState.calls.length = 0;
    confirmState.answer = false;
  });

  it('opens the account popover from the top-right avatar with identity + three entries', async () => {
    const { wrapper } = await mountHost('/', () => {
      // Seed the signed-in account so the popover shows the real identity (name + email).
      useAccountStore().setCurrentAccount({
        id: 'account-1',
        status: 'Active',
        profile: {
          nickname: 'Mobile User',
          realName: null,
          avatarUrl: null,
          bio: null,
          gender: 'Unspecified',
          birthday: null,
        },
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      } as never);
      useAuthenticationStore().$patch({
        account: { id: 'identity-1', name: 'Mobile User', email: 'mobile@example.com' },
        session: { id: 'session-1' },
      } as never);
    });
    const trigger = wrapper.get('[data-testid="mobile-account-trigger"]');
    expect(trigger.attributes('aria-haspopup')).toBe('dialog');
    await trigger.trigger('click');
    await flushPromises();
    const popover = document.querySelector('[data-testid="mobile-account-popover"]');
    expect(popover).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-account-name"]')?.textContent).toContain(
      'Mobile User',
    );
    // 三项：编辑资料 / 设置 / 退出登录
    expect(document.querySelector('[data-testid="mobile-account-email"]')?.textContent).toContain(
      'mobile@example.com',
    );
    expect(document.querySelector('[data-testid="mobile-account-edit-profile"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-account-settings"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-account-sign-out"]')).not.toBeNull();
    // The popover content is portaled above the header (z-50) — same tier as the desktop menu.
    expect(popover?.className).toContain('z-50');
    // The avatar falls back to the display-name initials when there is no avatar image.
    expect(
      document.querySelector('[data-testid="mobile-account-card-avatar"]')?.textContent?.trim(),
    ).toBe('MO');
    wrapper.unmount();
  });

  it('closes on Escape (Android back maps to Escape) without leaving the page', async () => {
    const { wrapper, router } = await mountHost('/');
    await wrapper.get('[data-testid="mobile-account-trigger"]').trigger('click');
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-account-popover"]')).not.toBeNull();
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-account-popover"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe('/');
    wrapper.unmount();
  });

  it('routes the three entries into the existing profile editor, settings dialog and sign-out flow', async () => {
    let logoutCalls = 0;
    const { wrapper } = await mountHost('/', undefined, {
      attachTo: document.body,
      logoutHandler: async () => {
        logoutCalls += 1;
      },
    });

    // 编辑资料 → existing AccountProfileEditorDialog via the shared intent.
    await wrapper.get('[data-testid="mobile-account-trigger"]').trigger('click');
    await flushPromises();
    const editButton = document.querySelector(
      '[data-testid="mobile-account-edit-profile"]',
    ) as HTMLElement;
    expect(editButton).not.toBeNull();
    editButton.click();
    await flushPromises();
    expect(document.querySelector('[data-testid="account-profile-editor-probe"]')).not.toBeNull();
    (document.querySelector('[data-testid="account-profile-editor-close"]') as HTMLElement).click();
    await flushPromises();
    expect(document.querySelector('[data-testid="account-profile-editor-probe"]')).toBeNull();

    // 设置 → existing full-screen UserSettingsView dialog; closing keeps the page.
    await wrapper.get('[data-testid="mobile-account-trigger"]').trigger('click');
    await flushPromises();
    (document.querySelector('[data-testid="mobile-account-settings"]') as HTMLElement).click();
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-account-settings-dialog"]')).not.toBeNull();
    (document.querySelector('[data-testid="user-settings-view-return"]') as HTMLElement).click();
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-account-settings-dialog"]')).toBeNull();
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);

    // 退出登录 → existing sign-out confirmation gate; cancel keeps the session, confirm runs once.
    await wrapper.get('[data-testid="mobile-account-trigger"]').trigger('click');
    await flushPromises();
    confirmState.answer = false;
    (document.querySelector('[data-testid="mobile-account-sign-out"]') as HTMLElement).click();
    await flushPromises();
    expect(confirmState.calls).toHaveLength(1);
    expect(logoutCalls).toBe(0);

    await wrapper.get('[data-testid="mobile-account-trigger"]').trigger('click');
    await flushPromises();
    confirmState.answer = true;
    (document.querySelector('[data-testid="mobile-account-sign-out"]') as HTMLElement).click();
    await flushPromises();
    expect(confirmState.calls).toHaveLength(2);
    expect(logoutCalls).toBe(1);
    wrapper.unmount();
  });
});

describe('mobile business home logic', () => {
  it('formats the count shapes: 0 weakened, 99+, unknown dash', () => {
    expect(formatMobileCapsuleCount(0)).toEqual({
      text: '0',
      unknown: false,
      zero: true,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(9)).toEqual({
      text: '9',
      unknown: false,
      zero: false,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(99)).toEqual({
      text: '99',
      unknown: false,
      zero: false,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(100)).toEqual({
      text: '99+',
      unknown: false,
      zero: false,
      overflow: true,
    });
    expect(formatMobileCapsuleCount(null)).toEqual({
      text: '—',
      unknown: true,
      zero: false,
      overflow: false,
    });
  });

  it('resolves the mobile badge tone with the desktop CapsuleCountBadge tiers', () => {
    // Same ramp as the desktop badge: 0 muted · 1–3 success · 4–6 primary · 7–9 warning · ≥10 destructive.
    expect(capsuleBadgeToneClass(0)).toBe('text-muted-foreground');
    expect(capsuleBadgeToneClass(1)).toBe('text-success');
    expect(capsuleBadgeToneClass(3)).toBe('text-success');
    expect(capsuleBadgeToneClass(4)).toBe('text-primary');
    expect(capsuleBadgeToneClass(6)).toBe('text-primary');
    expect(capsuleBadgeToneClass(7)).toBe('text-warning');
    expect(capsuleBadgeToneClass(9)).toBe('text-warning');
    expect(capsuleBadgeToneClass(10)).toBe('text-destructive');
    // Badge view: 99+ overflow, unknown dash, zero weakened.
    expect(resolveMobileCapsuleBadge(120)).toMatchObject({ text: '99+', overflow: true });
    expect(resolveMobileCapsuleBadge(null)).toMatchObject({
      text: '—',
      unknown: true,
      toneClass: 'text-muted-foreground',
    });
    expect(resolveMobileCapsuleBadge(0)).toMatchObject({ text: '0', zero: true });
  });

  it('groups schedule/notification as the desktop utility capsules (knowledge → schedule divider)', () => {
    expect(isShellUtilityCapsule('schedule')).toBe(true);
    expect(isShellUtilityCapsule('notification')).toBe(true);
    expect(isShellUtilityCapsule('note')).toBe(false);
    expect(isShellUtilityCapsule('goal')).toBe(false);
    expect(isShellUtilityCapsule('plugin:foo')).toBe(false);
  });

  it('selects the owning module for details and nothing on the Home root', () => {
    const entries = [
      { id: 'goal', label: '目标', route: '/goals', icon: (() => null) as never, count: 0 },
      { id: 'task', label: '任务', route: '/tasks', icon: (() => null) as never, count: 0 },
    ];
    expect(resolveMobileCapsuleActiveId(entries, '/')).toBeNull();
    expect(resolveMobileCapsuleActiveId(entries, '/goals')).toBe('goal');
    expect(resolveMobileCapsuleActiveId(entries, '/goals/7')).toBe('goal');
    expect(resolveMobileCapsuleActiveId(entries, '/tasks/7')).toBe('task');
    expect(resolveMobileCapsuleActiveId(entries, '/settings')).toBeNull();
  });

  it('resolves the navigation kind for the capsule bar', () => {
    expect(isMobileBusinessRoot('/')).toBe(true);
    expect(isMobileBusinessRoot('/goals')).toBe(false);
    expect(resolveMobileCapsuleNavigation('/', '/goals')).toBe('push');
    expect(resolveMobileCapsuleNavigation('/goals', '/tasks')).toBe('replace');
    expect(resolveMobileCapsuleNavigation('/goals/7', '/goals')).toBe('replace');
    expect(resolveMobileCapsuleNavigation('/goals', '/goals')).toBe('none');
  });

  it('navigates a first-level tab only when the section is not at its root', () => {
    expect(shouldNavigateMobileSection('business', 'me')).toBe(true);
    expect(shouldNavigateMobileSection('business', 'business', { atSectionRoot: true })).toBe(
      false,
    );
    expect(shouldNavigateMobileSection('business', 'business', { atSectionRoot: false })).toBe(
      true,
    );
    expect(shouldNavigateMobileSection('me', 'me')).toBe(false);
  });

  it('plans a tap against the in-flight navigation so the last tap of a burst wins', () => {
    // A burst of 「我」 then 「业务」 in one tick: the second tap must plan the
    // switch even though the route is still at `/`.
    expect(shouldNavigateMobileSectionTap('/', '/?section=me')).toBe(true);
    expect(shouldNavigateMobileSectionTap('/?section=me', '/')).toBe(true);
    // Re-tapping the planned target adds nothing (selected root is a no-op).
    expect(shouldNavigateMobileSectionTap('/', '/')).toBe(false);
    expect(shouldNavigateMobileSectionTap('/?section=me', '/?section=me')).toBe(false);
    // 「业务」 on a module page returns to the business Home root.
    expect(shouldNavigateMobileSectionTap('/goals', '/')).toBe(true);
  });
});

describe('shell fork keyboard helpers', () => {
  it('detects a soft keyboard only when the visual viewport is meaningfully inset', () => {
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 800, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 780, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    // Panned visual viewport: the offset counts toward the covered area.
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 600, visualOffsetTop: 200 }),
    ).toBe(false);
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: null, visualOffsetTop: 0 }),
    ).toBe(false);
  });

  it('treats only editable text controls as text entry', () => {
    const text = document.createElement('input');
    text.type = 'text';
    expect(isTextEntryElement(text)).toBe(true);

    const search = document.createElement('input');
    search.type = 'search';
    expect(isTextEntryElement(search)).toBe(true);

    const readOnly = document.createElement('input');
    readOnly.type = 'text';
    readOnly.readOnly = true;
    expect(isTextEntryElement(readOnly)).toBe(false);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(isTextEntryElement(checkbox)).toBe(false);

    const button = document.createElement('button');
    expect(isTextEntryElement(button)).toBe(false);

    const textarea = document.createElement('textarea');
    expect(isTextEntryElement(textarea)).toBe(true);
    textarea.readOnly = true;
    expect(isTextEntryElement(textarea)).toBe(false);

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    expect(isTextEntryElement(editable)).toBe(true);

    expect(isTextEntryElement(null)).toBe(false);
  });
});

describe('MobileMePage slice 4 — 我 page, settings, sign-out', () => {
  let logoutCalls: number;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    confirmState.calls.length = 0;
    confirmState.answer = false;
    logoutCalls = 0;
  });

  it('renders the 我 page as a traditional mobile user page with real identity and no fake actions', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);

    // No desktop chrome / account popover menu leaks into the mobile 我 page.
    for (const testId of [
      'shell-account-card',
      'shell-account-card-panel',
      'shell-account-identity',
      'shell-settings-dialog',
      'window-header',
    ]) {
      expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(false);
    }

    const page = wrapper.get('[data-testid="mobile-me-page"]');
    expect(page.exists()).toBe(true);
    // Without a host sync/update service the two rows are hidden outright (A2):
    // no read-only note and no dead action.
    expect(wrapper.find('[data-testid="mobile-me-services"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-sync-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-update-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sync-status-indicator"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="desktop-update-shell-indicator"]').exists()).toBe(false);

    // Real identity + entry points live inside the page.
    expect(wrapper.find('[data-testid="mobile-me-profile"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-settings"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-sign-out"]').exists()).toBe(true);
  });

  it('shows the current server address only from a real source, never a bundled localhost origin', async () => {
    const { resolveMobileServerAddress } = await import('./mobile-me-page');
    expect(resolveMobileServerAddress({ pageOrigin: 'https://memoflow.example.com' })).toBe(
      'https://memoflow.example.com',
    );
    expect(resolveMobileServerAddress({ runtimeBaseUrl: 'https://self.example.com/api' })).toBe(
      'https://self.example.com',
    );
    expect(
      resolveMobileServerAddress({ pageOrigin: 'https://localhost', runtimeBaseUrl: null }),
    ).toBeNull();
    expect(resolveMobileServerAddress({ pageOrigin: 'not-a-url' })).toBeNull();
  });

  it('uses Android back for the settings dialog before router history and releases the listener', async () => {
    const remove = vi.fn();
    const addListener = vi.fn(
      (_name: string, _callback: (event: { canGoBack: boolean }) => void) => ({ remove }),
    );
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { App: { addListener } },
    });
    const { wrapper, router } = await mountHost('/?section=me');
    const back = vi.spyOn(router, 'back').mockImplementation(() => {});
    expect(addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
    const onBack = addListener.mock.calls[0]![1];
    await wrapper.get('[data-testid="mobile-me-settings"]').trigger('click');
    await flushPromises();
    const dialog = '[data-testid="mobile-me-settings-dialog"]';
    expect(document.querySelector(dialog)).not.toBeNull();
    onBack({ canGoBack: true });
    await flushPromises();
    expect(document.querySelector(dialog)).toBeNull();
    expect(back).not.toHaveBeenCalled();
    onBack({ canGoBack: false });
    expect(back).not.toHaveBeenCalled();
    onBack({ canGoBack: true });
    expect(back).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    await flushPromises();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('opens settings full-screen from 我 and closes back into 我 at the same URL', async () => {
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    const before = router.currentRoute.value.fullPath;
    const page = wrapper.get('[data-testid="mobile-me-page"]').element;

    await wrapper.get('[data-testid="mobile-me-settings"]').trigger('click');
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-me-settings-dialog"]')).not.toBeNull();

    // Closing returns to the exact 我 URL and the page instance survives.
    const closeButton = document.querySelector<HTMLElement>(
      '[data-testid="user-settings-view-return"]',
    );
    expect(closeButton).not.toBeNull();
    closeButton!.click();
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-me-settings-dialog"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-me-page"]').element).toBe(page);
  });

  it('keeps the session when sign-out is cancelled and runs the existing handler when confirmed', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`, undefined, {
      logoutHandler: async () => {
        logoutCalls += 1;
      },
    });

    // Cancel: the confirmation gate asks once and the session stays.
    confirmState.answer = false;
    await wrapper.get('[data-testid="mobile-me-sign-out"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(1);
    expect(logoutCalls).toBe(0);
    expect(wrapper.find('[data-testid="mobile-me-sign-out-error"]').exists()).toBe(false);

    // Confirm: the same existing execution flow runs once.
    confirmState.answer = true;
    await wrapper.get('[data-testid="mobile-me-sign-out"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(2);
    expect(logoutCalls).toBe(1);
  });

  it('renders sync/update rows only when the host provides those services', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { render: () => h('div') } }],
    });
    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    await router.isReady();
    const wrapper = mount(ShellHost, {
      global: {
        plugins: [pinia, router, i18n],
        provide: {
          [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
          [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
          [DESKTOP_SYNC_STATUS_SERVICE_KEY as symbol]: {
            subscribe: () => () => {},
            getSnapshot: vi.fn(async () => ({ ok: false })),
            syncNow: vi.fn(async () => ({ ok: false })),
          },
          [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {
            subscribe: () => () => {},
            getSnapshot: vi.fn(async () => ({ ok: false })),
            check: vi.fn(async () => ({ ok: false })),
            restartAndInstall: vi.fn(async () => ({ ok: false })),
            installAndRestart: vi.fn(async () => ({ ok: false })),
          },
        },
        stubs: {
          UserSettingsView: UserSettingsViewStub,
          AccountProfileEditorDialog: AccountProfileEditorDialogStub,
        },
      },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-me-services"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-sync-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-update-row"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('resolves the mobile settings return target: in-app origin wins, deep links land on 我', async () => {
    const { resolveMobileSettingsReturn } = await import('./mobile-me-page');
    expect(resolveMobileSettingsReturn({ returnTo: `/?${MOBILE_SECTION_QUERY_KEY}=me` })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: '/goals' })).toEqual({
      path: '/goals',
      query: {},
    });
    expect(resolveMobileSettingsReturn({})).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: 'https://evil.example.com' })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: '/auth' })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
  });
});

describe('shell fork route mapping', () => {
  it('maps the root and module deep links to sections', () => {
    expect(resolveMobileSection('/', {})).toBe('business');
    expect(resolveMobileSection('/', { section: 'me' })).toBe('me');
    expect(resolveMobileSection('/', { section: ['me'] })).toBe('me');
    expect(resolveMobileSection('/', { section: 'unknown' })).toBe('business');
    // Issue #1986: the retired AI section falls back to business, never to a
    // hidden AI entry.
    expect(resolveMobileSection('/', { section: 'ai' })).toBe('business');
    expect(resolveMobileSection('/', { section: ['ai'] })).toBe('business');
    expect(resolveMobileSection('/goals', { section: 'me' })).toBe('business');
  });

  it('drops only the mobile section query and leaves ordinary links untouched', () => {
    expect(withoutMobileSectionQuery({ tab: 'general' })).toBeNull();
    expect(withoutMobileSectionQuery({ section: 'ai' })).toEqual({});
    expect(withoutMobileSectionQuery({ tab: 'general', section: 'me' })).toEqual({
      tab: 'general',
    });
  });
});

describe('MobileShell slice 6 — enablement and narrow-width acceptance', () => {
  const NARROW_WIDTHS = [360, 390, 412, 430];

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  });

  it('mounts each section page on its own route while the bottom bar stays hidden', async () => {
    const business = await mountHost('/');
    const me = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);

    for (const { wrapper } of [business, me]) {
      // 2027-01: the bar is hidden by not rendering it at all; no tab nodes exist.
      expect(wrapper.findAll('[data-testid^="mobile-tab-"]')).toHaveLength(0);
      expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);
    }

    // 每个入口各自挂真实页面，没有共用占位页。
    expect(business.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);
    expect(business.wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(false);
    expect(me.wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(true);
    expect(me.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(false);
    // The business top row exposes the Home entry and the avatar popover trigger.
    expect(business.wrapper.find('[data-testid="mobile-home-entry"]').exists()).toBe(true);
    expect(business.wrapper.find('[data-testid="mobile-account-trigger"]').exists()).toBe(true);

    // 旧的 AI 入口彻底退出：不留隐藏入口、不挂 AI 引导页或配对界面。
    const legacyAi = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(legacyAi.wrapper.find('[data-testid="mobile-ai-guide"]').exists()).toBe(false);
    expect(legacyAi.wrapper.find('[data-testid="mobile-tab-ai"]').exists()).toBe(false);
    expect(
      legacyAi.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section'),
    ).toBe('business');
  });

  it('keeps the narrow layout contracts at 360 / 390 / 412 / 430 CSS px', async () => {
    for (const width of NARROW_WIDTHS) {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      const { wrapper } = await mountHost('/');

      // 壳自己吃掉视口：任何内容都撑不宽页面（实测 scrollWidth === clientWidth）。
      const shell = wrapper.get('[data-testid="mobile-shell"]');
      expect(shell.classes()).toContain('w-full');
      expect(shell.classes()).toContain('overflow-hidden');
      expect(shell.classes()).toContain('flex-col');

      // 底栏 2027-01 起隐藏不渲染（仅隐藏渲染，组件代码与路由保留）。
      expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(false);

      // 业务 Header 的胶囊行是唯一横滑容器：胶囊变多或变大时在行内横滑，
      // 页面不被撑宽，正文不换行。
      const capsuleRow = wrapper.get('[data-testid="mobile-business-capsules"]');
      expect(capsuleRow.classes()).toContain('overflow-x-auto');

      for (const capsule of capsuleButtons(wrapper)) {
        // 紧凑胶囊：按固定宽高排布，行内横滑兜底。
        expect(capsule.classes()).toContain('w-8');
        expect(capsule.classes()).toContain('shrink-0');
        // 只放图标 + 右上角数字徽标：这里不再有会被截成「任…/日…」的模块文字标签。
        expect(capsule.findAll('svg')).toHaveLength(1);
        const badge = capsule.get('[data-testid="mobile-capsule-badge"]');
        expect(badge.classes()).toContain('absolute');
        expect(badge.classes()).toContain('tabular-nums');
        expect(badge.text()).toMatch(/^(\d+|99\+|—)$/);
      }
    }
  });

  it('keeps the two entries at the 767px narrow edge and the desktop shell from 768px upward', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 767 });
    const narrow = await mountHost('/');
    expect(narrow.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(narrow.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 768 });
    const wide = await mountHost('/');
    expect(wide.wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wide.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);

    // Electron 任意宽度都用桌面壳，窄窗口也不例外。
    hostState.desktop = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const electron = await mountHost('/');
    expect(electron.wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(electron.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);
  });
});
