import { defineComponent, h, type Component } from 'vue';
import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { describe, expect, it, vi } from 'vitest';
import { SETTING_UI_HOST_KEY } from '../setting-ui-host';
import { createSettingUiHost } from '@setting-ui-test-host/di/setting-ui-host';
import { createAccountUiHost, ACCOUNT_UI_HOST_KEY } from '@setting-ui-test-host/di/account-ui-host';
import {
  AI_LOCAL_AGENT_KEY,
  DESKTOP_STARTUP_SERVICE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
} from '@setting-ui-test-host/di/keys';
import { useSettingsSectionReset } from '../composables/useSettingsSectionReset';
import KnowledgeDesktopOnlySection from '../components/KnowledgeDesktopOnlySection.vue';
import { createSettingHubSections } from '../sections';
import UserSettingsView from './UserSettingsView.vue';
import enSetting from '@setting-ui-test-host/locales/en-US/setting';

const confirmMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>()),
  useConfirm: confirmMock,
}));

/**
 * Embedded mode contract (Issue #887): the shell dialog owns the surface, so the
 * view must take its section from `initialTab`, ignore the URL and close through
 * an event. Route mode keeps reading/writing `?tab=` exactly as before.
 *
 * Issue #927 shell: one header row carries the breadcrumb, the section restore
 * action and the only close control.
 */
const SettingsNavigationStub = defineComponent({
  name: 'SettingsNavigation',
  props: {
    items: { type: Array as () => { value: string }[], default: () => [] },
    active: { type: String, default: '' },
  },
  emits: ['select'],
  setup(props, { emit }) {
    return () =>
      h('nav', { 'data-active': props.active }, [
        ...props.items.map((item) =>
          h(
            'button',
            {
              type: 'button',
              'data-testid': `settings-tab-${item.value}`,
              onClick: () => emit('select', item.value),
            },
            item.value,
          ),
        ),
      ]);
  },
});

const PluginSettingsSectionStub = defineComponent({
  name: 'PluginSettingsSection',
  emits: ['openManagement'],
  setup(_, { emit }) {
    return () =>
      h(
        'button',
        {
          type: 'button',
          'data-testid': 'plugin-settings-open',
          onClick: () => emit('openManagement'),
        },
        'Open plugin management',
      );
  },
});

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en-US',
    messages: {
      'en-US': {
        common: { close: 'Close' },
        setting: enSetting,
        repository: { hub: { title: 'Knowledge' } },
      },
    },
  });
}

async function mountView(
  path: string,
  props: { initialTab?: string } = {},
  stubs: Record<string, Component> = {},
  provides: Record<symbol, unknown> = {
    [DESKTOP_STARTUP_SERVICE_KEY as symbol]: {},
    [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {},
  },
  deep = false,
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', component: UserSettingsView },
      { path: '/plugins', component: defineComponent({ render: () => null }) },
    ],
  });
  await router.push(path);
  await router.isReady();
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: 1280,
  });
  const replace = vi.spyOn(router, 'replace');
  const shellStore = {
    settingsNavigationOpen: true,
    setSettingsNavigationOpen: vi.fn(),
  };
  const settingHost = createSettingUiHost();
  const storeSpy = vi.spyOn(settingHost, 'useAppShellStore').mockReturnValue(shellStore);
  const global = {
    plugins: [router, createTestI18n()],
    provide: {
      [SETTING_UI_HOST_KEY as symbol]: settingHost,
      ...provides,
    },
    stubs: { SettingsNavigation: SettingsNavigationStub, ...stubs },
  };
  const wrapper = deep
    ? mount(UserSettingsView, { props, global })
    : shallowMount(UserSettingsView, { props, global });
  await flushPromises();
  return { router, wrapper, replace, storeSpy };
}

describe('UserSettingsView embedded mode', () => {
  it('keeps the section entries, their order and their labels unchanged', async () => {
    // The hub-owned part of the catalog: ids, labels and the stable order the
    // Settings navigation shows across grouped categories.
    expect(
      createSettingHubSections().map((section) => [section.id, section.labelKey, section.order]),
    ).toEqual([
      ['appearance', 'setting.groups.appearance', 10],
      ['shortcuts', 'setting.groups.shortcuts', 20],
      ['ai', 'setting.groups.aiProviders', 40],
      ['ai-tools', 'setting.groups.aiTools', 50],
      ['ai-mcp', 'setting.groups.aiMcp', 60],
      ['ai-permissions', 'setting.groups.aiPermissions', 70],
      ['ai-activity', 'setting.groups.aiActivity', 80],
      ['data', 'setting.groups.data', 140],
      ['plugins', 'setting.groups.plugins', 150],
      ['startup', 'setting.groups.startup', 160],
      ['updates', 'setting.groups.updates', 170],
    ]);

    // The rendered navigation is the whole registry: the hub sections plus the
    // Notification and Knowledge sections the composition root contributes, in
    // the same order as before the Notification section moved to its owner.
    const { wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'appearance' },
      {},
      {
        [DESKTOP_STARTUP_SERVICE_KEY as symbol]: {},
        [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {},
        [AI_LOCAL_AGENT_KEY as symbol]: {},
        [EXTERNAL_AGENT_SERVICE_KEY as symbol]: {},
      },
    );

    expect(
      wrapper.findAll('[data-testid^="settings-tab-"]').map((tab) => tab.attributes('data-testid')),
    ).toEqual([
      'settings-tab-appearance',
      'settings-tab-shortcuts',
      'settings-tab-notifications',
      'settings-tab-ai',
      'settings-tab-ai-tools',
      'settings-tab-ai-mcp',
      'settings-tab-ai-permissions',
      'settings-tab-ai-activity',
      'settings-tab-account',
      'settings-tab-account-devices',
      'settings-tab-account-applications',
      'settings-tab-account-tokens',
      'settings-tab-knowledge',
      'settings-tab-data',
      'settings-tab-plugins',
      'settings-tab-startup',
      'settings-tab-updates',
    ]);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('opens the account section through the registry and its subpage navigation seam', async () => {
    const AccountCompositionStub = defineComponent({
      name: 'AccountSettingsComposition',
      props: ['page'],
      emits: ['update:page'],
      setup(_, { emit }) {
        return () =>
          h('div', { 'data-testid': 'account-composition-stub' }, [
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'open-devices',
                onClick: () => emit('update:page', 'devices'),
              },
              'Devices',
            ),
          ]);
      },
    });
    const { wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'account' },
      { AccountSettingsComposition: AccountCompositionStub },
      {
        [DESKTOP_STARTUP_SERVICE_KEY as symbol]: {},
        [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {},
        [ACCOUNT_UI_HOST_KEY as symbol]: createAccountUiHost(),
      },
      true,
    );
    await wrapper.get('[data-testid="open-devices"]').trigger('click');
    expect(wrapper.get('nav').attributes('data-active')).toBe('account-devices');
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe('Devices');
    await wrapper.get('[data-testid="settings-tab-shortcuts"]').trigger('click');
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe(
      'Keyboard shortcuts',
    );
    await wrapper.get('[data-testid="settings-tab-account"]').trigger('click');
    await flushPromises();
    expect(wrapper.findComponent(AccountCompositionStub).props('page')).toBe('overview');
    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('takes the section from initialTab, ignores route changes and closes by event', async () => {
    const { router, wrapper, replace, storeSpy } = await mountView('/settings?tab=appearance', {
      initialTab: 'updates',
    });

    // initialTab wins over the URL that is still mounted behind the dialog.
    expect(wrapper.get('nav').attributes('data-active')).toBe('updates');

    await router.push('/settings?tab=ai');
    await flushPromises();
    expect(wrapper.get('nav').attributes('data-active')).toBe('updates');

    await wrapper.get('[data-testid="settings-tab-appearance"]').trigger('click');
    expect(wrapper.get('nav').attributes('data-active')).toBe('appearance');
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.tab).toBe('ai');

    await wrapper.get('[data-testid="settings-close"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
    // The old footer action is gone; the header X is the only close control.
    expect(wrapper.find('[data-testid="settings-return-to-app"]').exists()).toBe(false);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('never reads or writes ?tab= and only closes by event', async () => {
    const { router, wrapper, replace, storeSpy } = await mountView('/settings?tab=ai');

    // Without initialTab the view falls back to its own default; the URL is inert.
    expect(wrapper.get('nav').attributes('data-active')).toBe('appearance');

    await wrapper.get('[data-testid="settings-tab-updates"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('nav').attributes('data-active')).toBe('updates');
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.tab).toBe('ai');

    await wrapper.get('[data-testid="settings-close"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('keeps the breadcrumb on the active section and hides reset without a section action', async () => {
    const { wrapper, storeSpy } = await mountView('/settings', {
      initialTab: 'updates',
    });

    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe(
      'About & Updates',
    );
    // No section is mounted under shallowMount, so nothing registered a restore action.
    expect(wrapper.find('[data-testid="settings-restore-defaults"]').exists()).toBe(false);

    await wrapper.get('[data-testid="settings-tab-shortcuts"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe(
      'Keyboard shortcuts',
    );

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('honors ai-permissions deep link as a top-level tab when local agent is available and resets scroll on switch', async () => {
    const AIPermissionStub = defineComponent({
      name: 'AIPermissionSettings',
      setup() {
        return () => h('div', { 'data-testid': 'ai-permissions-stub' }, 'Permissions');
      },
    });
    const ToolsStub = defineComponent({
      name: 'ToolsSettingsSection',
      setup() {
        return () => h('div', { 'data-testid': 'ai-tools-stub' }, 'Tools');
      },
    });
    const { wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'ai-permissions' },
      {
        AIPermissionSettings: AIPermissionStub,
        ToolsSettingsSection: ToolsStub,
      },
      {
        [DESKTOP_STARTUP_SERVICE_KEY as symbol]: {},
        [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {},
        [AI_LOCAL_AGENT_KEY as symbol]: {},
      },
    );

    expect(wrapper.get('nav').attributes('data-active')).toBe('ai-permissions');
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe('Permissions');
    expect(wrapper.find('[data-testid="ai-permissions-stub"]').exists()).toBe(true);

    const scrollEl = wrapper.get('[data-testid="settings-content-scroll"]').element as HTMLElement;
    scrollEl.scrollTop = 180;

    await wrapper.get('[data-testid="settings-tab-ai-tools"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('nav').attributes('data-active')).toBe('ai-tools');
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe('Tools');
    expect(wrapper.find('[data-testid="ai-tools-stub"]').exists()).toBe(true);
    expect(scrollEl.scrollTop).toBe(0);

    await wrapper.get('[data-testid="settings-tab-shortcuts"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe(
      'Keyboard shortcuts',
    );

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('restores only the active section, and only after the confirmation', async () => {
    const resetAction = vi.fn(async () => undefined);
    // A section that owns a default registers its own mutation with the shell.
    const AppearanceSection = defineComponent({
      name: 'UserPreferenceSettingsSection',
      setup() {
        useSettingsSectionReset('appearance', resetAction);
        return () => h('div', { 'data-testid': 'appearance-section' });
      },
    });
    confirmMock.mockReset();
    const { wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'appearance' },
      { UserPreferenceSettingsSection: AppearanceSection },
    );

    const restore = wrapper.get('[data-testid="settings-restore-defaults"]');

    // Cancelling the confirmation leaves the section untouched.
    confirmMock.mockResolvedValueOnce(false);
    await restore.trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(resetAction).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    await restore.trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(resetAction).toHaveBeenCalledTimes(1);

    // The registered action belongs to the appearance section only.
    await wrapper.get('[data-testid="settings-tab-updates"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="settings-restore-defaults"]').exists()).toBe(false);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('keeps the knowledge entry but shows a read-only page on Web', async () => {
    const WebKnowledgeSection = defineComponent({
      setup: () => () => h('div', { 'data-testid': 'web-knowledge-page' }),
    });
    const EditableKnowledgeSection = defineComponent({
      setup: () => () => h('div', { 'data-testid': 'editable-knowledge-page' }),
    });
    const { wrapper, storeSpy } = await mountView(
      '/settings?tab=knowledge',
      { initialTab: 'knowledge' },
      {
        KnowledgeDesktopOnlySection: WebKnowledgeSection,
        KnowledgeSettingsSection: EditableKnowledgeSection,
      },
      {},
    );

    expect(wrapper.find('[data-testid="settings-tab-knowledge"]').exists()).toBe(true);
    expect(wrapper.get('nav').attributes('data-active')).toBe('knowledge');
    expect(wrapper.find('[data-testid="web-knowledge-page"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="editable-knowledge-page"]').exists()).toBe(false);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('renders the Web knowledge page without any write control', async () => {
    const wrapper = mount(KnowledgeDesktopOnlySection, {
      global: { plugins: [createTestI18n()] },
    });

    expect(wrapper.get('[data-testid="knowledge-desktop-only"]').text()).toContain(
      'Settings → Knowledge',
    );
    expect(wrapper.findAll('button, input, textarea, select, form')).toHaveLength(0);

    wrapper.unmount();
  });

  it('keeps the editable knowledge section on Desktop', async () => {
    const WebKnowledgeSection = defineComponent({
      setup: () => () => h('div', { 'data-testid': 'web-knowledge-page' }),
    });
    const EditableKnowledgeSection = defineComponent({
      setup: () => () => h('div', { 'data-testid': 'editable-knowledge-page' }),
    });
    const { wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'knowledge' },
      {
        KnowledgeDesktopOnlySection: WebKnowledgeSection,
        KnowledgeSettingsSection: EditableKnowledgeSection,
      },
    );

    expect(wrapper.find('[data-testid="settings-tab-knowledge"]').exists()).toBe(true);
    expect(wrapper.get('nav').attributes('data-active')).toBe('knowledge');
    expect(wrapper.find('[data-testid="editable-knowledge-page"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="web-knowledge-page"]').exists()).toBe(false);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('shows the plugins section on Desktop and honors the plugins deep link', async () => {
    const { wrapper, storeSpy } = await mountView(
      '/settings?tab=plugins',
      { initialTab: 'plugins' },
      { PluginSettingsSection: PluginSettingsSectionStub },
    );

    // The shell maps `?tab=plugins` to `initialTab`; the injected desktop signal
    // keeps the section both in the navigation and on the active surface.
    expect(wrapper.find('[data-testid="settings-tab-plugins"]').exists()).toBe(true);
    expect(wrapper.get('nav').attributes('data-active')).toBe('plugins');
    expect(wrapper.get('[data-testid="settings-breadcrumb-current"]').text()).toBe('Plugins');
    expect(wrapper.find('[data-testid="plugin-settings-open"]').exists()).toBe(true);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('hides the plugins section and falls back on Web', async () => {
    const { wrapper, storeSpy } = await mountView(
      '/settings?tab=plugins',
      { initialTab: 'plugins' },
      { PluginSettingsSection: PluginSettingsSectionStub },
      {},
    );

    // Without the desktop capability there is no navigation entry and the deep
    // link lands on the default section instead of a blank plugins surface.
    expect(wrapper.find('[data-testid="settings-tab-plugins"]').exists()).toBe(false);
    expect(wrapper.get('nav').attributes('data-active')).toBe('appearance');
    expect(wrapper.find('[data-testid="plugin-settings-open"]').exists()).toBe(false);

    wrapper.unmount();
    storeSpy.mockRestore();
  });

  it('keeps plugin management inside settings', async () => {
    const { router, wrapper, storeSpy } = await mountView(
      '/settings',
      { initialTab: 'plugins' },
      { PluginSettingsSection: PluginSettingsSectionStub },
    );

    await wrapper.get('[data-testid="plugin-settings-open"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/settings');
    expect(wrapper.emitted('close')).toBeUndefined();

    wrapper.unmount();
    storeSpy.mockRestore();
  });
});
