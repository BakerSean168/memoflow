import { createAccountUiHost } from '../../di/account-ui-host';
/** @vitest-environment happy-dom */

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter, useRoute } from 'vue-router';
import { defineComponent, h, inject, nextTick, onMounted, reactive, ref } from 'vue';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ACCOUNT_SERVICE_KEY, DESKTOP_UPDATE_SERVICE_KEY } from '../../di/keys';
import type { DesktopUpdateService } from '../../di/types';
import { ok } from '@memoflow/transport-contracts/result';
import type { DesktopUpdateSnapshotDTO } from '@memoflow/desktop-contracts';
import AppShell from './AppShell.vue';
import T3Surface from './T3Surface.vue';
import BusinessPanel from './BusinessPanel.vue';
import { MAX_BUSINESS_TABS, MODULE_TITLE_KEYS, useAppShellStore } from './useAppShellStore';
import { useTabObjectTitle } from './useTabTitle';
import { keyboard } from '../../shared/keyboard/runtime';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import { createNotificationUiHost } from '../../di/notification-ui-host';
import { NOTIFICATION_UI_HOST_KEY } from '@memoflow/notification-ui/host';
import { ACCOUNT_UI_HOST_KEY } from '@memoflow/account-ui/host';

installShellTestCleanup();
const notificationHost = createNotificationUiHost();
const accountHost = createAccountUiHost();

vi.mock('@memoflow/notification-ui', async (importOriginal) => {
  const { ref: vueRef } = await import('vue');
  return {
    ...(await importOriginal<typeof import('@memoflow/notification-ui')>()),
    useNotificationAttentionQuery: () => ({
      attentionCount: vueRef(0),
      hasUnread: vueRef(false),
      refetch: vi.fn(async () => undefined),
    }),
  };
});

vi.mock('./useCapsuleBadgeCounts', async () => {
  const { ref: vueRef } = await import('vue');
  return {
    useCapsuleBadgeCounts: () => ({
      goal: vueRef(0),
      task: vueRef(0),
      routine: vueRef(0),
      schedule: vueRef(0),
      knowledge: vueRef(0),
    }),
  };
});

vi.mock('@memoflow/schedule-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/schedule-ui')>()),
  formatScheduleCapsuleLabel: () => '',
  useCalendarView: () => ({
    getScheduleCapsuleSnapshot: () => null,
    ensureTodayLoaded: vi.fn(async () => undefined),
  }),
}));

vi.mock('../../shared/composables/useDesktopWindowControls', () => ({
  useDesktopWindowControls: () => ({
    windowControlsState: { isMaximized: false },
    startListening: vi.fn(),
    stopListening: vi.fn(),
    minimizeWindow: vi.fn(),
    toggleMaximize: vi.fn(),
    closeWindow: vi.fn(),
  }),
}));

vi.mock('../../shared/utils/desktop-auth-recovery', () => ({
  hasDesktopAuthApi: () => false,
}));

const passThrough = (name: string) =>
  defineComponent({
    name,
    setup(_props, { slots }) {
      return () => h('div', slots.default?.());
    },
  });

const activeChatConversationId = ref<string | null>(null);
const conversationList = reactive<
  {
    id: string;
    title?: string;
    name?: string;
    status?: string;
    updatedAt?: number;
  }[]
>([
  { id: 'conversation-a', title: 'A' },
  { id: 'conversation-b', title: 'B' },
]);
const restoreConversation = vi.fn(async (id: string) => {
  const item = conversationList.find((item) => item.id === id);
  if (item) item.status = 'Active';
  return true;
});
const selectConversation = vi.fn(async (summary: { id: string }) => {
  activeChatConversationId.value = summary.id;
});
const startNewConversation = vi.fn(() => {
  activeChatConversationId.value = null;
});
const deleteConversation = vi.fn(async (id: string) => {
  if (activeChatConversationId.value === id) activeChatConversationId.value = null;
});

const requestComposerFocus = vi.fn();

const AIChatViewStub = defineComponent({
  name: 'AIChatView',
  props: {
    composerVisible: { type: Boolean, default: true },
  },
  setup(props, { expose, slots }) {
    const aiControlsAvailable = inject('memoflow.aiControlsAvailable', true);
    expose({
      conversationList,
      conversationListLoading: false,
      chatConversationId: activeChatConversationId,
      selectConversation,
      startNewConversation,
      deleteConversation,
      restoreConversation,
      requestComposerFocus,
    });

    return () =>
      aiControlsAvailable
        ? h(
            'div',
            {
              'data-testid': 'ai-chat-view',
              'data-composer-visible': String(props.composerVisible),
            },
            slots['header-start']?.(),
          )
        : h('p', { role: 'status' }, 'Web AI 不可用，请使用桌面端 BYOA。');
  },
});

const WindowHeaderStub = defineComponent({
  name: 'WindowHeader',
  setup(_props, { slots }) {
    return () => h('header', { 'data-testid': 'window-header-stub' }, slots['status-actions']?.());
  },
});

let aiPaneWidth = 720;
let resizeAiPane: (width: number) => void;

interface SidebarConversationEntry {
  id: string;
  title: string;
}

const ConversationSidebarStub = defineComponent({
  name: 'ConversationSidebar',
  props: {
    groups: {
      type: Array<{ labelKey: string; items: SidebarConversationEntry[] }>,
      default: () => [],
    },
    archivedConversations: {
      type: Array<SidebarConversationEntry>,
      default: () => [],
    },
  },
  emits: ['select-conversation', 'new-conversation', 'delete-conversation', 'restore-conversation'],
  setup(props, { emit }) {
    return () =>
      h('aside', { 'data-testid': 'conversation-sidebar' }, [
        h(
          'ul',
          { 'data-testid': 'conversation-sidebar-archived' },
          props.archivedConversations.map((item) =>
            h(
              'li',
              {
                key: item.id,
                'data-testid': 'conversation-sidebar-archived-row',
              },
              [
                h('span', item.title),
                h(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'conversation-sidebar-restore',
                    onClick: () => emit('restore-conversation', item.id),
                  },
                  'restore',
                ),
              ],
            ),
          ),
        ),
        h(
          'ul',
          { 'data-testid': 'conversation-sidebar-groups' },
          props.groups.flatMap((group) =>
            group.items.map((item) =>
              h('li', { key: item.id, 'data-testid': 'conversation-sidebar-row' }, item.title),
            ),
          ),
        ),
      ]);
  },
});

const TodayOverviewPanelStub = defineComponent({
  name: 'TodayOverviewPanel',
  props: ['active'],
  setup() {
    return () => h('div', { 'data-testid': 'today-overview-panel' }, 'Today');
  },
});

/**
 * Settings dialog seam: the shell owns the dialog, the settings module owns the
 * view. The stub records the embedded `initialTab` contract the dialog passes down.
 */
const UserSettingsViewStub = defineComponent({
  name: 'UserSettingsView',
  props: {
    initialTab: { type: String, default: undefined },
  },
  emits: ['close'],
  setup(props, { emit }) {
    return () =>
      h(
        'div',
        {
          'data-testid': 'user-settings-view-stub',
          'data-initial-tab': props.initialTab ?? '',
        },
        [
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'user-settings-view-return',
              onClick: () => emit('close'),
            },
            'Back',
          ),
        ],
      );
  },
});

let goalRouteMountCount = 0;

/**
 * Issue #927: the settings view owns the only close control now that the dialog
 * header is gone. The stub stands in for its X, closing through the same `close`
 * event the shell routes into `returnFromSettingsScene`.
 */
function clickSettingsClose(): void {
  document.querySelector<HTMLElement>('[data-testid="user-settings-view-return"]')!.click();
}
const GoalRouteProbe = defineComponent({
  name: 'GoalRouteProbe',
  setup() {
    onMounted(() => {
      goalRouteMountCount += 1;
    });
    return () =>
      h('div', { 'data-testid': 'goal-draft-probe' }, [
        h('input', { 'data-testid': 'shell-resize-focus-probe' }),
      ]);
  },
});

const objectTitles = new Map<string, ReturnType<typeof ref<string | null>>>();
const GoalObjectProbe = defineComponent({
  name: 'GoalObjectProbe',
  setup() {
    const id = String(useRoute().params.id);
    const title = ref<string | null>(null);
    objectTitles.set(id, title);
    useTabObjectTitle(title);
    return () => h('input', { 'data-testid': 'goal-object-draft', 'data-goal-id': id });
  },
});

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { untitled: 'Untitled', close: 'Close' },
      setting: { title: 'App Settings' },
      account: {
        profile: {
          nickname: 'Nickname',
          bio: 'Bio',
          changeAvatar: 'Change avatar',
          avatarRecommendation: 'Recommended: 200x200 pixels',
        },
        placeholder: { nickname: 'Enter nickname', bio: 'About you' },
        profileEditor: {
          title: 'Edit profile',
          description: 'Update your profile.',
          nicknameHint: 'Nickname must be 2–20 characters.',
          unsaved: "Don't forget to save your changes!",
          reset: 'Reset',
          save: 'Save',
          saving: 'Saving…',
        },
      },
      nav: {
        capsule: {
          goal: 'Goals',
          task: 'Tasks',
          note: 'Notes',
          reminder: 'Reminders',
          notification: 'Notifications',
        },
        schedule: 'Schedule',
      },
      shell: {
        hideSidePanel: 'Hide side panel',
        update: {
          ready: 'Update {version} ready',
          attention: 'Update needs attention',
          openSettings: 'Open update settings',
        },
        conversation: {
          today: 'Today',
          last7Days: 'Last 7 days',
          earlier: 'Earlier',
          navigation: 'Conversation navigation',
          resize: 'Resize conversations',
        },
        panel: {
          home: 'Today',
          workflow: 'Workflow',
          closeWorkflow: 'Close workflow',
          closeTab: 'Close tab',
          enterFocus: 'Enter focus',
          exitFocus: 'Exit focus',
          resize: 'Resize business panel',
        },
      },
    },
  },
});

const shellAccountService = {
  getMyProfile: vi.fn().mockResolvedValue({
    ok: true,
    data: {
      account: {
        id: 'account-1',
        status: 'Active',
        profile: {
          nickname: 'Shell User',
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

async function mountShell(
  initialPath = '/',
  attachTo?: Element,
  updateService?: DesktopUpdateService,
  aiControlsAvailable = true,
  hasT3Host = false,
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/goals', component: GoalRouteProbe },
      { path: '/goals/:id', component: GoalObjectProbe },
      {
        path: '/settings',
        // No named `settings` view: the route is only a dialog deep link now.
        component: { render: () => null },
      },
    ],
  });
  await router.push(initialPath);
  await router.isReady();

  const wrapper = mount(AppShell, {
    attachTo,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        'memoflow.aiControlsAvailable': aiControlsAvailable,
        'memoflow.t3Views': hasT3Host,
        [NOTIFICATION_UI_HOST_KEY as symbol]: notificationHost,
        [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
        ...(updateService ? { [DESKTOP_UPDATE_SERVICE_KEY as symbol]: updateService } : {}),
        // The shell owns the profile editor dialog; its account seam lives at the
        // app root in production, so the shell spec supplies the same slot.
        [ACCOUNT_SERVICE_KEY as symbol]: shellAccountService,
      },
      stubs: {
        AIChatView: AIChatViewStub,
        WindowHeader: WindowHeaderStub,
        ConversationSidebar: ConversationSidebarStub,
        BusinessPanel,
        TodayOverviewPanel: TodayOverviewPanelStub,
        PanelErrorBoundary: passThrough('PanelErrorBoundary'),
        UserSettingsView: UserSettingsViewStub,
      },
    },
  });
  await nextTick();
  return { wrapper, router, store: useAppShellStore() };
}

describe('AppShell right-panel integration', () => {
  beforeEach(() => {
    aiPaneWidth = 720;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          if (target.getAttribute('data-testid') !== 'ai-workspace-pane') return;
          resizeAiPane = (width) =>
            this.callback(
              [{ contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          resizeAiPane(aiPaneWidth);
        }
        disconnect() {}
      },
    );
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1280,
    });
    goalRouteMountCount = 0;
    objectTitles.clear();
    activeChatConversationId.value = null;
    requestComposerFocus.mockClear();
  });

  it('keeps thirteen object tabs, scopes late titles, and preserves each draft on return', async () => {
    const { wrapper, router, store } = await mountShell('/goals/0');
    const initialDraft = wrapper.get<HTMLInputElement>('[data-testid="goal-object-draft"]');
    await initialDraft.setValue('draft 0');
    expect(store.activeTab?.titleKey).toBe(MODULE_TITLE_KEYS.goal);
    const titles = ['获取机动车驾驶证', ...Array.from({ length: 12 }, (_, i) => `Goal ${i + 1}`)];
    for (let i = 1; i < titles.length; i++) {
      const route = `/goals/${i}`;
      expect(
        store.openTab({
          module: 'goal',
          route,
          title: 'Goals',
          titleKey: MODULE_TITLE_KEYS.goal,
          intent: 'deeplink',
        }).evictionCandidateId,
      ).toBeNull();
      await router.push(route);
      await flushPromises();
      await wrapper.get('[data-testid="goal-object-draft"]').setValue(`draft ${i}`);
      objectTitles.get(String(i))!.value = titles[i]!;
      await nextTick();
      expect(store.activeTab?.title).toBe(titles[i]);
    }
    expect(MAX_BUSINESS_TABS).toBe(30);
    expect(store.tabs).toHaveLength(13);
    objectTitles.get('0')!.value = titles[0]!;
    await nextTick();
    expect(store.activeTab?.title).toBe(titles[12]);
    for (let i = 0; i < titles.length; i++) {
      await router.push(`/goals/${i}`);
      await flushPromises();
      const input = wrapper.get<HTMLInputElement>('[data-testid="goal-object-draft"]');
      expect(input.element.value).toBe(`draft ${i}`);
      expect(store.activeTab?.title).toBe(titles[i]);
    }
    objectTitles.get('12')!.value = 'Renamed goal';
    await nextTick();
    expect(store.activeTab?.title).toBe('Renamed goal');
    await router.push('/goals');
    await flushPromises();
    expect(store.activeTab?.titleKey).toBe(MODULE_TITLE_KEYS.goal);
    wrapper.unmount();
  });

  it('keeps one visible Web unavailable status mounted across repeated viewport focus changes', async () => {
    const { wrapper, store } = await mountShell('/', document.body, undefined, false);
    const status = wrapper.get('[role="status"]').element;
    expect(wrapper.get('[role="status"]').isVisible()).toBe(true);

    for (const width of [768, 1024, 1440, 768, 1440, 768, 1440, 768, 1440]) {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      window.dispatchEvent(new Event('resize'));
      await nextTick();
      const statuses = wrapper.findAll('[role="status"]');
      expect(statuses).toHaveLength(1);
      expect(statuses[0].element).toBe(status);
      expect(statuses[0].isVisible()).toBe(true);
      expect(wrapper.find('[data-testid="ai-chat-view"]').exists()).toBe(false);
      if (width === 768) {
        expect(store.layout).toBe('focus');
        expect(wrapper.get('[data-testid="shell-business-pane-host"]').isVisible()).toBe(true);
      }
    }
    wrapper.unmount();
  });

  it('hides the chat composer in focus and restores it with a focus request', async () => {
    const { wrapper, store } = await mountShell('/goals');
    if (!store.rightPanelOpen) store.toggleRightPanel();
    await nextTick();
    const businessHost = wrapper.get('[data-testid="shell-business-pane-host"]')
      .element as HTMLElement;
    const aiView = wrapper.get('[data-testid="ai-chat-view"]').element;
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'true',
    );

    store.toggleFocus();
    await nextTick();
    expect(wrapper.get('[data-testid="app-shell"]').attributes('data-shell-state')).toBe('focus');
    // Issue #951: full-screen focus owns only the business surface — the chat
    // column (and its composer) is hidden, with no composer-sized padding under
    // the panel.
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'false',
    );
    expect(businessHost.style.paddingBottom).toBe('');
    expect(requestComposerFocus).not.toHaveBeenCalled();
    // The running conversation is only hidden, never remounted or aborted.
    expect(wrapper.get('[data-testid="ai-chat-view"]').element).toBe(aiView);

    store.toggleFocus();
    await nextTick();
    expect(wrapper.get('[data-testid="app-shell"]').attributes('data-shell-state')).toBe('split');
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'true',
    );
    // Leaving focus hands the returning input its focus, so typing works immediately.
    expect(requestComposerFocus).toHaveBeenCalledTimes(1);
  });

  it('does not steal focus from an open dialog when leaving focus', async () => {
    const { store } = await mountShell('/goals');
    if (!store.rightPanelOpen) store.toggleRightPanel();
    await nextTick();

    store.toggleFocus();
    await nextTick();
    requestComposerFocus.mockClear();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogButton = document.createElement('button');
    dialog.appendChild(dialogButton);
    document.body.appendChild(dialog);
    onTestFinished(() => dialog.remove());
    dialogButton.focus();
    expect(document.activeElement).toBe(dialogButton);

    // #958: viewport geometry may restore split while the user is inside a modal;
    // that must not pull focus out of the dialog into the returning composer.
    store.toggleFocus();
    await nextTick();
    expect(store.layout).toBe('split');
    expect(requestComposerFocus).not.toHaveBeenCalled();

    dialog.remove();
    store.toggleFocus();
    await nextTick();
    store.toggleFocus();
    await nextTick();
    expect(requestComposerFocus).toHaveBeenCalledTimes(1);
  });

  describe.sequential('cleanup after an aborted case', () => {
    let abandoned: Awaited<ReturnType<typeof mountShell>>;
    let host: HTMLDivElement;
    let originalMatchMedia: typeof window.matchMedia;
    let originalConfirm: typeof window.confirm;
    let originalHeight: number;
    const navigation = vi.fn(() => false);

    it.fails('aborts after mounting without reaching manual unmount', async () => {
      originalMatchMedia = window.matchMedia;
      originalConfirm = window.confirm;
      originalHeight = window.innerHeight;
      host = document.createElement('div');
      document.body.appendChild(host);
      onTestFinished(() => host.remove());
      abandoned = await mountShell('/goals', host);
      onTestFinished(abandoned.router.beforeEach(navigation));
      window.confirm = vi.fn(() => false);
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        value: 390,
      });
      vi.stubGlobal('matchMedia', vi.fn());
      vi.useFakeTimers();
      setTimeout(() => window.confirm('leaked timer'), 1000);
      // Model an assertion failure before the success-path wrapper.unmount().
      throw new Error('simulated assertion abort');
    });

    it('mounts the next shell without duplicate shortcut registrations', async () => {
      const { wrapper } = await mountShell('/goals');
      expect(abandoned.wrapper.exists()).toBe(false);
      expect(host.isConnected).toBe(false);
      expect(window.matchMedia).toBe(originalMatchMedia);
      expect(window.confirm).toBe(originalConfirm);
      expect(window.innerHeight).toBe(originalHeight);
      expect(vi.isFakeTimers()).toBe(false);
      // Neither the test guard nor the shell's route-sync hook may survive.
      const abandonedState = JSON.stringify(abandoned.store.$state);
      await abandoned.router.push('/settings');
      expect(navigation).not.toHaveBeenCalled();
      expect(JSON.stringify(abandoned.store.$state)).toBe(abandonedState);
      expect(keyboard.engine.available('module.goal.preview')).toBe(true);
      wrapper.unmount();
      expect(keyboard.engine.available('module.goal.preview')).toBe(false);
    });
  });

  it('releases an interrupted business resize on unmount', async () => {
    const originalUserSelect = document.body.style.userSelect;
    const originalCursor = document.body.style.cursor;
    const { wrapper, store } = await mountShell('/goals');
    await wrapper.get('[data-testid="business-panel-resizer"]').trigger('pointerdown', {
      pointerId: 31,
      clientX: 700,
    });
    wrapper.unmount();
    expect(document.body.style.userSelect).toBe(originalUserSelect);
    expect(document.body.style.cursor).toBe(originalCursor);
    const state = JSON.stringify(store.$state);
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 31, clientX: 650 }));
    expect(JSON.stringify(store.$state)).toBe(state);
  });

  it.each(['frame', 'guard'] as const)('cancels the resize focus %s on unmount', async (stage) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const { wrapper } = await mountShell('/goals', host);
    const input = wrapper.get('[data-testid="shell-resize-focus-probe"]')
      .element as HTMLInputElement;
    input.focus();
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return 73;
    });
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    await wrapper
      .get('[data-testid="business-panel-resizer"]')
      .trigger('pointerdown', { pointerId: 32, clientX: 700 });
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 32 }));
    expect(frames).toHaveLength(1);
    if (stage === 'guard') {
      frames[0](performance.now());
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    }

    wrapper.unmount();
    if (stage === 'frame') expect(cancelFrame).toHaveBeenCalledWith(73);
    expect(vi.getTimerCount()).toBe(0);
    // A stale focus guard would focus a replacement matching the old input.
    const replacement = document.createElement('input');
    replacement.dataset.testid = 'shell-resize-focus-probe';
    host.appendChild(replacement);
    document.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(document.activeElement).not.toBe(replacement);
  });

  it('releases its preview-entry callback on unmount', async () => {
    const { wrapper } = await mountShell('/goals');
    wrapper.unmount();
    const activate = vi.fn();
    onTestFinished(keyboard.register('module.goal.activate', activate));
    onTestFinished(() => keyboard.closePreview());
    keyboard.togglePreview('goal');
    keyboard.engine.execute('preview.open');
    expect(activate).not.toHaveBeenCalled();
  });

  it('routes the update indicator through the settings dialog without starting an install', async () => {
    const ready: DesktopUpdateSnapshotDTO = {
      currentVersion: '1.2.0',
      channel: 'stable',
      owner: 'memoflow-direct',
      capabilities: {
        canCheck: true,
        canBackgroundCheck: true,
        canDownload: true,
        canSelfInstall: true,
        canAutoDownload: true,
        installAuthority: 'memoflow',
      },
      state: {
        type: 'ready',
        intent: 'background',
        release: {
          version: '1.3.0',
          channel: 'stable',
          publishedAt: null,
          releaseNotes: null,
          releaseNotesUrl: null,
        },
      },
    };
    const unsubscribe = vi.fn();
    const service: DesktopUpdateService = {
      getDiagnostics: vi.fn(async () => ({
        ok: false as const,
        error: { code: 'INTERNAL_ERROR', message: 'Unavailable' },
      })),
      getSnapshot: vi.fn(async () => ok(ready)),
      check: vi.fn(async () => ok(ready)),
      restartAndInstall: vi.fn(async () => ok(ready)),
      subscribe: vi.fn(() => unsubscribe),
    };
    const { wrapper, router, store } = await mountShell('/goals', undefined, service);
    await flushPromises();

    await wrapper.get('[data-testid="desktop-update-shell-indicator"]').trigger('click');
    await flushPromises();

    // The dialog is the entry surface: the workspace route and the shell origin
    // bookkeeping stay untouched, so closing it returns to the same view.
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();
    const settingsView = wrapper.getComponent(UserSettingsViewStub);
    expect(settingsView.props('initialTab')).toBe('updates');
    expect(store.settingsOrigin).toBeNull();
    expect(wrapper.find('[data-testid="settings-view"]').exists()).toBe(false);
    expect(service.check).not.toHaveBeenCalled();
    expect(service.restartAndInstall).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('opens settings in a dialog from the gear and closes back into the workspace', async () => {
    const { wrapper, router, store } = await mountShell('/goals');
    const businessView = wrapper.get('[data-testid="goal-draft-probe"]').element;

    await wrapper.get('[data-testid="shell-open-settings"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/goals');
    const dialog = document.querySelector<HTMLElement>('[data-testid="shell-settings-dialog"]');
    expect(dialog).not.toBeNull();
    // contentClass overrides the workspace recipe geometry through cn ordering.
    expect(dialog!.dataset.productDialogRecipe).toBe('workspace');
    expect(dialog!.classList.contains('sm:max-w-6xl')).toBe(true);
    expect(dialog!.classList.contains('h-[85vh]')).toBe(true);
    expect(dialog!.classList.contains('sm:h-[85vh]')).toBe(true);
    // The settings view scrolls internally; the shell body neither scrolls nor pads.
    const body = dialog!.querySelector<HTMLElement>('[data-testid="product-dialog-body"]')!;
    expect(body.classList.contains('overflow-hidden')).toBe(true);
    expect(body.classList.contains('p-0')).toBe(true);
    expect(body.classList.contains('px-5')).toBe(false);
    // No footer content means no empty bordered footer bar.
    expect(dialog!.querySelector('[data-testid="product-dialog-footer"]')).toBeNull();
    // Issue #927: the dialog has no title bar, so the settings view owns the only
    // header row (breadcrumb, restore defaults, close).
    expect(dialog!.querySelector('[data-testid="shell-settings-dialog-close"]')).toBeNull();
    // Default entry: no `?tab=`, so the settings view falls back to its own default.
    expect(wrapper.getComponent(UserSettingsViewStub).props('initialTab')).toBeUndefined();
    expect(store.settingsOrigin).toBeNull();

    // Closing is a local state change: no navigation, workspace instance survives.
    // Dialog content is teleported to body, so it is queried from the document.
    clickSettingsClose();
    await flushPromises();
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).toBeNull();
    expect(wrapper.get('[data-testid="goal-draft-probe"]').element).toBe(businessView);
    expect(router.currentRoute.value.fullPath).toBe('/goals');

    // Reopened: the same close event still ends the dialog.
    await wrapper.get('[data-testid="shell-open-settings"]').trigger('click');
    await flushPromises();
    clickSettingsClose();
    await flushPromises();
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).toBeNull();
    wrapper.unmount();
  });

  it('opens the shortcuts section in the settings dialog from the keyboard command', async () => {
    const { wrapper, router } = await mountShell('/goals');

    keyboard.engine.execute('app.shortcuts');
    await flushPromises();

    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();
    expect(wrapper.getComponent(UserSettingsViewStub).props('initialTab')).toBe('shortcuts');
    wrapper.unmount();
  });

  it('stacks a later dialog above the settings dialog at equal z-index', async () => {
    const { wrapper } = await mountShell('/goals');
    await wrapper.get('[data-testid="shell-open-settings"]').trigger('click');
    await flushPromises();

    const settingsDialog = document.querySelector<HTMLElement>(
      '[data-testid="shell-settings-dialog"]',
    );
    expect(settingsDialog).not.toBeNull();

    // Every dialog opened on top of settings (settings-section dialogs such as the
    // shortcut recorder, or shell dialogs like the profile editor) mounts through
    // DialogPortal at z-50, so the later mount paints above the settings content.
    const profileEditor = wrapper.getComponent({
      name: 'AccountProfileEditorDialog',
    });
    profileEditor.vm.$emit('update:open', true);
    await flushPromises();
    await nextTick();

    const nestedDialog = document.querySelector<HTMLElement>(
      '[data-testid="profile-editor-dialog"]',
    );
    expect(nestedDialog).not.toBeNull();
    // DOCUMENT_POSITION_FOLLOWING means the nested content comes after the settings
    // content in DOM order, which is what decides the paint order for equal z-index.
    expect(
      settingsDialog!.compareDocumentPosition(nestedDialog!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    profileEditor.vm.$emit('update:open', false);
    await flushPromises();
    wrapper.unmount();
  });

  it('mounts Home by default without a shell-owned workflow surface', async () => {
    const { wrapper } = await mountShell();

    expect(wrapper.get('[data-testid="today-overview-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="shell-workflow-surface"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps conversation navigation inside the AI pane with only a business resizer', async () => {
    const { wrapper } = await mountShell();
    const aiPane = wrapper.get('[data-testid="ai-workspace-pane"]');
    expect(
      aiPane.get('[data-testid="shell-sidebar-pane"]').attributes('data-sidebar-presentation'),
    ).toBe('docked');
    expect(wrapper.find('[data-testid="conversation-sidebar-resizer"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="business-panel-resizer"]').attributes()).toMatchObject({
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
    });
    expect(
      wrapper
        .get('[data-testid="window-header-stub"]')
        .find('[data-testid="shell-sidebar-toggle"]')
        .exists(),
    ).toBe(false);
    expect(
      wrapper
        .get('[data-testid="ai-chat-view"]')
        .find('[data-testid="shell-sidebar-toggle"]')
        .exists(),
    ).toBe(true);
    wrapper.unmount();
  });

  it('uses the AI pane width for local overlay navigation without changing business geometry', async () => {
    aiPaneWidth = 400;
    const { wrapper, store } = await mountShell('/goals');
    const state = JSON.stringify(store.$state);
    const business = wrapper.get('[data-testid="shell-business-pane-host"]').element;
    expect(wrapper.find('[data-testid="shell-sidebar-pane"]').exists()).toBe(false);
    await wrapper.get('[data-testid="shell-sidebar-toggle"]').trigger('click');
    const aiPane = wrapper.get('[data-testid="ai-workspace-pane"]');
    expect(
      aiPane.get('[data-testid="shell-sidebar-pane"]').attributes('data-sidebar-presentation'),
    ).toBe('overlay');
    expect(aiPane.find('[data-testid="conversation-local-backdrop"]').exists()).toBe(true);
    await aiPane.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[data-testid="shell-sidebar-pane"]').exists()).toBe(false);
    expect(JSON.stringify(store.$state)).toBe(state);
    expect(wrapper.get('[data-testid="shell-business-pane-host"]').element).toBe(business);
    resizeAiPane(720);
    await nextTick();
    expect(
      wrapper.get('[data-testid="shell-sidebar-pane"]').attributes('data-sidebar-presentation'),
    ).toBe('docked');
    wrapper.unmount();
  });

  it('preserves a manually collapsed AI sidebar across narrow and wide pane sizes', async () => {
    const { wrapper } = await mountShell('/goals');
    await wrapper.get('[data-testid="shell-sidebar-toggle"]').trigger('click');
    expect(wrapper.find('[data-testid="shell-sidebar-pane"]').exists()).toBe(false);
    resizeAiPane(400);
    await nextTick();
    await wrapper.get('[data-testid="shell-sidebar-toggle"]').trigger('click');
    expect(
      wrapper.get('[data-testid="shell-sidebar-pane"]').attributes('data-sidebar-presentation'),
    ).toBe('overlay');
    resizeAiPane(720);
    await nextTick();
    expect(wrapper.find('[data-testid="shell-sidebar-pane"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps the panel DOM mounted while hidden and keeps Focus independent from the sidebar', async () => {
    const { wrapper, router, store } = await mountShell();
    await router.push('/goals');
    await nextTick();
    const businessPanel = wrapper.get('[data-testid="business-panel"]').element;

    store.closeRightPanel();
    await nextTick();
    expect(wrapper.get('[data-testid="business-panel"]').element).toBe(businessPanel);
    expect(wrapper.get('[data-testid="goal-draft-probe"]').exists()).toBe(true);

    store.toggleRightPanel();
    store.toggleFocus();
    await nextTick();
    expect(wrapper.get('[data-testid="conversation-sidebar"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="app-shell"]').attributes('data-shell-state')).toBe('focus');
    wrapper.unmount();
  });

  it('reapplies viewport focus when reopening the right panel on a narrow screen', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    const { wrapper, store } = await mountShell();

    store.closeRightPanel();
    await nextTick();
    store.setLayout('split', 'default');
    await nextTick();

    store.toggleRightPanel();
    await nextTick();

    expect(store.layout).toBe('focus');
    expect(store.layoutReason).toBe('viewport');
    expect(wrapper.get('[data-testid="app-shell"]').attributes('data-shell-state')).toBe('focus');
    wrapper.unmount();
  });

  it('collapses the panel from the focus control when 800px cannot hold two panes', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 800,
    });
    const { wrapper, store } = await mountShell('/goals');

    // Two-pane minimum is AI 320 + business 520, without a separate sidebar budget.
    expect(store.layout).toBe('focus');
    expect(store.layoutReason).toBe('viewport');
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'false',
    );
    const toggle = wrapper.get('[data-testid="business-panel-focus-toggle"]');
    expect(toggle.attributes('aria-label')).toBe('Hide side panel');

    await toggle.trigger('click');
    await flushPromises();
    await nextTick();

    expect(store.rightPanelOpen).toBe(false);
    // 收起面板不改写用户布局偏好（旧行为会把 split 持久化后立刻回滚）。
    expect(store.layoutPreference).toBeNull();
    expect(wrapper.get('[data-testid="app-shell"]').attributes('data-shell-state')).toBe('chat');
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'true',
    );
    wrapper.unmount();
  });

  it('keeps the T3 chat mounted across both fullscreen controls and settings', async () => {
    const { wrapper, store } = await mountShell('/goals', document.body, undefined, true, true);
    store.setPanelWidth(640);
    await nextTick();
    const chat = wrapper.getComponent(T3Surface);
    const column = wrapper.get('[data-testid="shell-ai-column"]');
    const toggle = wrapper.get('[data-testid="business-panel-focus-toggle"]');
    const header = wrapper.getComponent(WindowHeaderStub);
    expect(wrapper.find('[data-testid="ai-chat-view"]').exists()).toBe(false);
    expect(column.classes()).toContain('workspace-primary-surface--gutter');
    await toggle.trigger('click');
    expect(chat.props('hidden')).toBe(true);
    header.vm.$emit('toggle-right-panel');
    await flushPromises();
    expect(chat.props('hidden')).toBe(false);
    expect(column.classes()).not.toContain('workspace-primary-surface--gutter');
    header.vm.$emit('toggle-right-panel');
    await flushPromises();
    expect(chat.props('hidden')).toBe(true);
    await toggle.trigger('click');
    expect(column.classes()).toContain('workspace-primary-surface--gutter');
    await wrapper.get('[data-testid="shell-open-settings"]').trigger('click');
    await flushPromises();
    expect(chat.props('hidden')).toBe(true);
    clickSettingsClose();
    await flushPromises();
    expect(chat.props('hidden')).toBe(false);
    expect(wrapper.getComponent(T3Surface).element).toBe(chat.element);
    expect(store.panelWidth).toBe(640);
    wrapper.unmount();
  });

  it('keeps the focus/split toggle where split geometry holds', async () => {
    const { wrapper, store } = await mountShell('/goals');
    expect(store.layout).toBe('split');
    expect(
      wrapper.get('[data-testid="business-panel-focus-toggle"]').attributes('aria-label'),
    ).toBe('Enter focus');

    await wrapper.get('[data-testid="business-panel-focus-toggle"]').trigger('click');
    await nextTick();
    expect(store.layout).toBe('focus');
    expect(store.layoutReason).toBe('user');
    expect(store.rightPanelOpen).toBe(true);
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'false',
    );

    await wrapper.get('[data-testid="business-panel-focus-toggle"]').trigger('click');
    await nextTick();
    expect(store.layout).toBe('split');
    expect(store.layoutPreference).toBe('split');
    expect(wrapper.get('[data-testid="ai-chat-view"]').attributes('data-composer-visible')).toBe(
      'true',
    );
    wrapper.unmount();
  });

  it('updates the persisted business width from the visible gutter resizer', async () => {
    const { wrapper, store } = await mountShell('/goals');
    const resizer = wrapper.get('[data-testid="business-panel-resizer"]');

    expect(store.panelWidth).toBeNull();
    await resizer.trigger('pointerdown', { pointerId: 11, clientX: 640 });
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 11,
        clientX: 620,
        bubbles: true,
      }),
    );
    await nextTick();

    expect(store.panelWidthSource).toBe('user');
    expect(store.panelWidth).toBe(654);

    window.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 11,
        clientX: 620,
        bubbles: true,
      }),
    );
    wrapper.unmount();
  });

  it('restores the active input after a panel-resize pointer gesture settles', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const { wrapper } = await mountShell('/goals', host);
    const input = wrapper.get('[data-testid="shell-resize-focus-probe"]')
      .element as HTMLInputElement;
    const resizer = wrapper.get('[data-testid="business-panel-resizer"]');
    const scheduledFrames: FrameRequestCallback[] = [];
    const animationFrame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        scheduledFrames.push(callback);
        return scheduledFrames.length;
      });

    input.focus();
    expect(document.activeElement).toBe(input);

    await resizer.trigger('pointerdown', { pointerId: 7, clientX: 700 });
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, bubbles: true }));

    // Model the browser's trailing native focus behavior after the pointerup listener.
    (resizer.element as HTMLElement).focus();
    expect(document.activeElement).toBe(resizer.element);
    expect(scheduledFrames.length).toBeGreaterThanOrEqual(1);

    for (let index = 0; index < 5 && scheduledFrames.length > 0; index += 1) {
      scheduledFrames.shift()?.(performance.now());
    }
    expect(document.activeElement).toBe(input);

    // Close the lingering gesture guard so it cannot leak into later tests.
    document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 21, bubbles: true }));
    animationFrame.mockRestore();
    wrapper.unmount();
    host.remove();
  });

  it('redirects a late native focus steal that lands after the resize restore', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const { wrapper } = await mountShell('/goals', host);
    const input = wrapper.get('[data-testid="shell-resize-focus-probe"]')
      .element as HTMLInputElement;
    const resizer = wrapper.get('[data-testid="business-panel-resizer"]');
    const scheduledFrames: FrameRequestCallback[] = [];
    const animationFrame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        scheduledFrames.push(callback);
        return scheduledFrames.length;
      });

    input.focus();
    await resizer.trigger('pointerdown', { pointerId: 7, clientX: 700 });
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, bubbles: true }));

    // The restore settles first; only afterwards does the browser's trailing
    // native focus default steal focus for the focusable drag handle. The
    // gesture guard must keep redirecting such late steals — not just for one
    // frame — because loaded machines can defer the native default far beyond
    // the next animation frame.
    scheduledFrames.splice(0, 1).forEach((frame) => frame(performance.now()));
    expect(document.activeElement).toBe(input);
    (resizer.element as HTMLElement).focus();
    expect(document.activeElement).toBe(input);
    (resizer.element as HTMLElement).focus();
    expect(document.activeElement).toBe(input);

    // A real user interaction ends the guard; later focus changes stay untouched.
    document.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, bubbles: true }));
    (resizer.element as HTMLElement).focus();
    expect(document.activeElement).toBe(resizer.element);

    animationFrame.mockRestore();
    wrapper.unmount();
    host.remove();
  });

  it.each(
    (['select', 'new', 'keyboard-new', 'delete'] as const).flatMap((action) =>
      (['split', 'focus'] as const).flatMap((layout) =>
        [true, false].map((open) => ({ action, layout, open })),
      ),
    ),
  )(
    '$action conversation preserves the workspace ($layout, panel open: $open)',
    async ({ action, layout, open }) => {
      const { wrapper, router, store } = await mountShell('/goals');
      activeChatConversationId.value = 'conversation-a';
      await nextTick();
      store.setLayout(layout, 'user');
      if (!open) store.closeRightPanel();
      store.setPanelWidth(700);
      store.setSidebarWidth(280);
      store.setSurfaceStatus('dirty');
      await nextTick();
      const input = wrapper.get('[data-testid="shell-resize-focus-probe"]');
      await input.setValue('Unsaved goal draft');
      const businessView = wrapper.get('[data-testid="goal-draft-probe"]').element as HTMLElement;
      businessView.scrollTop = 120;
      const before = JSON.stringify(store.$state);
      const originalConfirm = window.confirm;
      const confirm = vi.fn(() => false);
      window.confirm = confirm;
      const navigation = vi.fn(() => false);
      const removeGuard = router.beforeEach(navigation);
      onTestFinished(removeGuard);

      const sidebar = wrapper.getComponent(ConversationSidebarStub);
      if (action === 'select') sidebar.vm.$emit('select-conversation', 'conversation-b');
      if (action === 'new') sidebar.vm.$emit('new-conversation');
      if (action === 'keyboard-new') keyboard.engine.execute('conversation.new');
      if (action === 'delete') sidebar.vm.$emit('delete-conversation', 'conversation-a');
      await flushPromises();

      expect(activeChatConversationId.value).toBe(action === 'select' ? 'conversation-b' : null);
      expect(JSON.stringify(store.$state)).toBe(before);
      expect(router.currentRoute.value.fullPath).toBe('/goals');
      expect(wrapper.get('[data-testid="goal-draft-probe"]').element).toBe(businessView);
      expect(businessView.scrollTop).toBe(120);
      expect((input.element as HTMLInputElement).value).toBe('Unsaved goal draft');
      expect(goalRouteMountCount).toBe(1);
      expect(confirm).not.toHaveBeenCalled();
      expect(navigation).not.toHaveBeenCalled();
      if (action === 'new' || action === 'keyboard-new')
        expect(startNewConversation).toHaveBeenCalledWith('chat');
      if (action === 'delete') expect(deleteConversation).toHaveBeenCalledWith('conversation-a');
      window.confirm = originalConfirm;
      removeGuard();
      wrapper.unmount();
    },
  );

  it.each(['focus', 'split'] as const)(
    'restores global %s intent after a narrow viewport without changing tabs',
    async (preference) => {
      const { wrapper, store } = await mountShell('/goals');
      store.setLayout(preference, 'user');
      const tabId = store.activeTabId;
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: 390,
      });
      window.dispatchEvent(new Event('resize'));
      await nextTick();
      expect(store.layout).toBe('focus');
      expect(store.layoutPreference).toBe(preference);
      activeChatConversationId.value = 'conversation-b';
      await nextTick();
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: 1280,
      });
      window.dispatchEvent(new Event('resize'));
      await nextTick();
      expect(store.layout).toBe(preference);
      expect(store.layoutReason).toBe('user');
      expect(store.activeTabId).toBe(tabId);
      expect(goalRouteMountCount).toBe(1);
      wrapper.unmount();
    },
  );

  it('mounts a cold business deep link once after creating its shell tab', async () => {
    const { wrapper, store } = await mountShell('/goals');
    await nextTick();

    expect(store.activeTab?.route).toBe('/goals');
    expect(goalRouteMountCount).toBe(1);
    wrapper.unmount();
  });

  it('shows archived conversations in the sidebar partition and restores them into the list', async () => {
    conversationList.push({
      id: 'archived-test',
      name: 'Archived test',
      status: 'Archived',
      updatedAt: Date.parse('2026-11-01T10:00:00Z'),
    });
    const { wrapper } = await mountShell('/goals');
    try {
      const archivedSection = wrapper.get('[data-testid="conversation-sidebar-archived"]');
      expect(archivedSection.text()).toContain('Archived test');
      expect(wrapper.get('[data-testid="conversation-sidebar-groups"]').text()).not.toContain(
        'Archived test',
      );

      await wrapper.get('[data-testid="conversation-sidebar-restore"]').trigger('click');
      await flushPromises();
      expect(restoreConversation).toHaveBeenCalledWith('archived-test');
      expect(wrapper.find('[data-testid="conversation-sidebar-archived-row"]').exists()).toBe(
        false,
      );
      expect(wrapper.get('[data-testid="conversation-sidebar-groups"]').text()).toContain(
        'Archived test',
      );
    } finally {
      wrapper.unmount();
      conversationList.splice(
        conversationList.findIndex((item) => item.id === 'archived-test'),
        1,
      );
    }
  });

  it('does not render archived conversations in the settings dialog', async () => {
    conversationList.push({
      id: 'archived-test',
      name: 'Archived test',
      status: 'Archived',
      updatedAt: Date.now(),
    });
    const { wrapper, router } = await mountShell('/goals');
    try {
      await router.push('/settings?tab=ai');
      await flushPromises();
      expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();
      expect(wrapper.getComponent(UserSettingsViewStub).props('initialTab')).toBe('ai');
      expect(wrapper.find('[data-testid="settings-archived-conversations"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="settings-restore-conversation"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      conversationList.splice(
        conversationList.findIndex((item) => item.id === 'archived-test'),
        1,
      );
    }
  });

  it('keeps the workspace and AI instance mounted while the settings dialog is open', async () => {
    const { wrapper, router } = await mountShell('/goals');
    await nextTick();
    expect(goalRouteMountCount).toBe(1);
    const aiInstance = wrapper.get('[data-testid="ai-chat-view"]').element;

    await router.push('/settings');
    await flushPromises();

    // The deep link opens the dialog over the workspace; no full-page settings scene.
    expect(wrapper.find('[data-testid="settings-view"]').exists()).toBe(false);
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();
    const workspaceHost = wrapper.get('[data-testid="shell-workspace-main"]').element
      .parentElement as HTMLElement;
    expect(workspaceHost.style.display).not.toBe('none');
    expect(wrapper.get('[data-testid="ai-chat-view"]').element).toBe(aiInstance);
    expect(goalRouteMountCount).toBe(1);

    // Closing replaces the settings URL with the saved origin; the AI instance and
    // the business tab are reused rather than remounted.
    clickSettingsClose();
    await flushPromises();
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(wrapper.get('[data-testid="ai-chat-view"]').element).toBe(aiInstance);
    expect(wrapper.get('[data-testid="goal-draft-probe"]').exists()).toBe(true);
    expect(goalRouteMountCount).toBe(1);
    wrapper.unmount();
  });

  it('leaves a settings deep link through Escape with the origin restored', async () => {
    const { wrapper, router } = await mountShell('/goals');
    await flushPromises();

    await router.push('/settings?tab=ai');
    await flushPromises();
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    await flushPromises();

    // Issue #927: the view's X, Escape and the backdrop all end in the same close
    // handler, so every dismissal restores the captured origin route.
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    wrapper.unmount();
  });

  it('opens the settings dialog on a direct settings URL and replaces it on close', async () => {
    const { wrapper, router } = await mountShell('/settings?tab=ai');
    await flushPromises();

    // A reloaded deep link still lands on the workspace with the dialog open.
    expect(wrapper.get('[data-testid="app-shell"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="settings-view"]').exists()).toBe(false);
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).not.toBeNull();
    expect(wrapper.getComponent(UserSettingsViewStub).props('initialTab')).toBe('ai');

    // No captured origin on a cold load: closing goes Home instead of leaving a
    // blank page on the settings route.
    clickSettingsClose();
    await flushPromises();
    expect(document.querySelector('[data-testid="shell-settings-dialog"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe('/');
    wrapper.unmount();
  });

  it('keeps the profile editor dialog behind the shell-provided intent', async () => {
    const { wrapper } = await mountShell();
    const dialog = wrapper.findComponent({
      name: 'AccountProfileEditorDialog',
    });
    expect(dialog.exists()).toBe(true);
    expect(dialog.props('open')).toBe(false);
    expect(document.querySelector('[data-testid="profile-editor-dialog"]')).toBeNull();

    // v-model write → the shell intent is the single owner of the open flag.
    dialog.vm.$emit('update:open', true);
    await flushPromises();
    await nextTick();
    expect(dialog.props('open')).toBe(true);
    expect(document.querySelector('[data-testid="profile-editor-dialog"]')).not.toBeNull();

    // Clean dialog: closing through the same binding hides it again.
    dialog.vm.$emit('update:open', false);
    await flushPromises();
    await nextTick();
    expect(dialog.props('open')).toBe(false);
    expect(document.querySelector('[data-testid="profile-editor-dialog"]')).toBeNull();
  });
});
