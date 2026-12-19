/** @vitest-environment happy-dom */

import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import { Target } from '@lucide/vue';
import WindowHeader from './WindowHeader.vue';

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { expand: 'Expand', collapse: 'Collapse' },
      setting: { title: 'Settings' },
      nav: {
        capsule: {
          goal: 'Goals',
          task: 'Tasks',
          note: 'Notes',
          reminder: 'Reminders',
          notification: 'Notifications',
        },
      },
      shell: {
        back: 'Back',
        forward: 'Forward',
        showSidePanel: 'Show side panel',
        hideSidePanel: 'Hide side panel',
        moduleNav: 'Module navigation',
        moduleWithCount: '{name}, {count} items',
        previewModule: 'Preview {name}',
        openSchedule: 'Open schedule',
        enterModule: 'Enter',
        previewPlaceholder: 'Preview',
        schedule: { empty: 'Nothing scheduled today' },
        settings: { returnToApp: 'Back to app' },
        window: { minimize: 'Minimize', maximize: 'Maximize', close: 'Close' },
      },
    },
  },
});

describe('WindowHeader desktop drag contract', () => {
  it('keeps module navigation without a panel toggle on Web', () => {
    const wrapper = mount(WindowHeader, {
      props: {
        businessOnly: true,
        rightPanelOpen: true,
        isDesktop: false,
        capsules: [{ id: 'goal', label: 'Goals', route: '/goals', icon: Target }],
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('[data-testid="shell-right-panel-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="shell-primary-capsules"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it('keeps the flexible titlebar surface draggable while interactive navigation opts out', () => {
    const wrapper = mount(WindowHeader, {
      props: {
        sidebarCollapsed: false,
        rightPanelOpen: true,
        isDesktop: true,
        capsules: [{ id: 'goal', label: 'Goals', route: '/goals', icon: Target }],
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.get('[data-testid="window-header"]').classes()).toContain('window-header--drag');
    expect(wrapper.get('[data-testid="window-header-drag-surface"]').classes()).not.toContain(
      'no-drag',
    );
    expect(wrapper.get('[data-testid="shell-primary-capsules"]').classes()).toContain('no-drag');
    for (const button of wrapper.findAll('button[aria-label]')) {
      expect(button.element.tagName).toBe('BUTTON');
      expect(button.attributes('aria-label')).toBeTruthy();
      expect(button.classes()).toContain('h-8');
      // Corner badges no longer contribute to the preview action width.
      expect(button.classes()).toEqual(
        expect.arrayContaining([expect.stringMatching(/^(w-8|min-w-8|min-w-4)$/)]),
      );
    }
    wrapper.unmount();
  });
});

describe('WindowHeader macOS window-control inset', () => {
  it('reserves the header start edge through the named inset variable only on macOS', () => {
    const mac = mount(WindowHeader, {
      props: { sidebarCollapsed: false, rightPanelOpen: true, isDesktop: true, isMac: true },
      global: { plugins: [i18n] },
    });
    expect(mac.get('[data-testid="window-header"]').classes()).toContain(
      'pl-[var(--window-controls-inset)]',
    );
    mac.unmount();

    const nonMac = mount(WindowHeader, {
      props: { sidebarCollapsed: false, rightPanelOpen: true, isDesktop: true, isMac: false },
      global: { plugins: [i18n] },
    });
    expect(nonMac.get('[data-testid="window-header"]').classes()).not.toContain(
      'pl-[var(--window-controls-inset)]',
    );
    nonMac.unmount();
  });
});

describe('WindowHeader workspace navigation', () => {
  it('renders generic shell status actions without owning their business domain', () => {
    const wrapper = mount(WindowHeader, {
      props: {
        sidebarCollapsed: false,
        rightPanelOpen: true,
      },
      slots: {
        'status-actions': '<button data-testid="status-action-probe">Status</button>',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.get('[data-testid="shell-status-actions"]').classes()).toContain('no-drag');
    expect(wrapper.get('[data-testid="status-action-probe"]').text()).toBe('Status');
  });

  it('renders compound module capsules without the redundant workspace launcher', async () => {
    const wrapper = mount(WindowHeader, {
      props: {
        sidebarCollapsed: false,
        rightPanelOpen: true,
        capsules: [{ id: 'goal', label: 'Goals', route: '/goals', icon: Target }],
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="shell-workspace-launcher"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="capsule-nav-goal"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="capsule-preview-goal"]').exists()).toBe(true);

    await wrapper.get('[data-testid="capsule-nav-goal"]').trigger('click');
    expect(wrapper.emitted('open-module')).toEqual([[{ id: 'goal', route: '/goals' }]]);
  });

  it('renders a host-provided entry without preview and marks the selected route', () => {
    const wrapper = mount(WindowHeader, {
      props: {
        sidebarCollapsed: false,
        rightPanelOpen: true,
        capsules: [
          {
            id: 'plugin:demo.body:body',
            label: 'Body',
            route: '/plugins/demo.body/body',
            icon: Target,
            preview: false,
            active: true,
          },
        ],
      },
      global: { plugins: [i18n] },
    });

    const entry = wrapper.get('[data-testid="capsule-nav-plugin:demo.body:body"]');
    expect(entry.attributes('aria-current')).toBe('page');
    expect(wrapper.find('[data-testid="capsule-preview-plugin:demo.body:body"]').exists()).toBe(
      false,
    );
    wrapper.unmount();
  });

  it('uses the single shell header as the Settings page header', async () => {
    const wrapper = mount(WindowHeader, {
      props: {
        mode: 'settings',
        sidebarCollapsed: false,
        rightPanelOpen: true,
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.get('[data-testid="window-header"]').attributes('data-header-mode')).toBe(
      'settings',
    );
    expect(wrapper.find('[data-testid="shell-primary-capsules"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="settings-window-header-title"]').text()).toContain(
      'Settings',
    );
    expect(wrapper.find('[data-testid="shell-sidebar-toggle"]').exists()).toBe(false);

    expect(wrapper.emitted('toggle-sidebar')).toBeUndefined();
  });

  it('exposes a dynamic right-panel toggle without changing sidebar state', async () => {
    const wrapper = mount(WindowHeader, {
      props: {
        sidebarCollapsed: false,
        rightPanelOpen: true,
      },
      global: { plugins: [i18n] },
    });

    const toggle = wrapper.get('[data-testid="shell-right-panel-toggle"]');
    expect(toggle.attributes('aria-label')).toBe('Hide side panel');
    expect(toggle.attributes('aria-pressed')).toBe('true');
    await toggle.trigger('click');
    expect(wrapper.emitted('toggle-right-panel')).toHaveLength(1);
    expect(wrapper.emitted('toggle-sidebar')).toBeUndefined();
  });
});

it('keeps utility modules before global actions and separates the account from window controls', () => {
  const wrapper = mount(WindowHeader, {
    props: {
      rightPanelOpen: true,
      capsules: [
        { id: 'goal', label: 'Goals', route: '/goals', icon: Target },
        {
          id: 'schedule',
          label: 'Schedule',
          route: '/schedule',
          icon: Target,
          placement: 'utility',
        },
        {
          id: 'notification',
          label: 'Notifications',
          route: '/notifications',
          icon: Target,
          placement: 'utility',
        },
      ],
    },
    slots: { 'status-actions': '<button data-testid="account-probe">Account</button>' },
    global: { plugins: [i18n] },
  });
  const primary = wrapper.get('[data-testid="shell-primary-capsules"]');
  const utility = wrapper.get('[data-testid="shell-utility-capsules"]');
  expect(primary.find('[data-testid="capsule-nav-schedule"]').exists()).toBe(false);
  expect(utility.find('[data-testid="capsule-nav-schedule"]').exists()).toBe(true);
  expect(utility.find('[data-testid="capsule-nav-notification"]').exists()).toBe(true);
  const order = wrapper.findAll('[data-testid]').map((node) => node.attributes('data-testid'));
  expect(order.indexOf('shell-utility-capsules')).toBeLessThan(
    order.indexOf('shell-status-actions'),
  );
  expect(order.indexOf('account-probe')).toBeLessThan(order.indexOf('shell-account-divider'));
  expect(order.indexOf('shell-account-divider')).toBeLessThan(
    order.indexOf('shell-right-panel-toggle'),
  );
  wrapper.unmount();
});
