import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import settingZh from '../../locales/zh-CN/setting';
import shellZh from '../../locales/zh-CN/shell';
import {
  MOBILE_NOTIFICATION_PORT_KEY,
  type MobileNotificationBannerItem,
  type MobileNotificationPermissionState,
  type MobileNotificationPermissionView,
  type MobileNotificationPort,
} from '../../di/mobile-notification';
import MobileNotificationBanner from './MobileNotificationBanner.vue';
import MobileSettingsPage from './MobileSettingsPage.vue';

function createFakePort(
  initialPermission: MobileNotificationPermissionState = 'prompt',
  initialBanner: MobileNotificationBannerItem | null = null,
) {
  let banner: MobileNotificationBannerItem | null = initialBanner;
  let permission: MobileNotificationPermissionView = {
    state: initialPermission,
    canRequest: initialPermission === 'prompt',
    canOpenSettings: initialPermission === 'denied' || initialPermission === 'blocked',
    hasRequestedBefore: initialPermission === 'denied',
  };
  const bannerListeners = new Set<
    (state: { current: MobileNotificationBannerItem | null }) => void
  >();
  const permissionListeners = new Set<(view: MobileNotificationPermissionView) => void>();

  const port: MobileNotificationPort = {
    getPermission: () => permission,
    subscribePermission(listener) {
      permissionListeners.add(listener);
      return () => permissionListeners.delete(listener);
    },
    checkPermission: vi.fn(async () => permission),
    requestPermission: vi.fn(async () => permission),
    openSettings: vi.fn(async () => true),
    getBanner: () => ({ current: banner }),
    subscribeBanner(listener) {
      bannerListeners.add(listener);
      return () => bannerListeners.delete(listener);
    },
    dismissBanner: vi.fn((key?: string) => {
      if (banner && (key === undefined || banner.key === key)) {
        banner = null;
        for (const listener of bannerListeners) listener({ current: null });
      }
    }),
    onBannerClick: vi.fn((item: MobileNotificationBannerItem) => {
      if (banner?.key === item.key) {
        banner = null;
        for (const listener of bannerListeners) listener({ current: null });
      }
    }),
  };

  return {
    port,
    setBanner(next: MobileNotificationBannerItem | null) {
      banner = next;
      for (const listener of bannerListeners) listener({ current: next });
    },
    setPermission(state: MobileNotificationPermissionState) {
      permission = {
        state,
        canRequest: state === 'prompt',
        canOpenSettings: state === 'denied' || state === 'blocked',
        hasRequestedBefore: state === 'denied',
      };
      for (const listener of permissionListeners) listener(permission);
    },
  };
}

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    messages: {
      'zh-CN': {
        shell: shellZh,
        setting: settingZh,
      },
    },
  });
}

describe('MobileNotificationBanner (#1690 E3-b)', () => {
  it('renders single, summary and first-denial banners and navigates to /notifications on click', async () => {
    const { port, setBanner } = createFakePort('denied', {
      kind: 'single',
      key: 'k1',
      notificationId: 'NotificationId_1',
      title: '任务到期',
      body: '请在今天完成 E3-b 开发与验证。',
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: defineComponent({ template: '<div />' }) },
        { path: '/notifications', component: defineComponent({ template: '<div />' }) },
      ],
    });
    const pushSpy = vi.spyOn(router, 'push');
    await router.push('/');
    await router.isReady();

    const wrapper = mount(MobileNotificationBanner, {
      global: {
        plugins: [createTestI18n(), router],
        provide: {
          [MOBILE_NOTIFICATION_PORT_KEY as symbol]: port,
        },
      },
    });

    expect(wrapper.get('[data-testid="mobile-notification-banner-title"]').text()).toBe('任务到期');
    expect(wrapper.get('[data-testid="mobile-notification-banner-body"]').classes()).toContain(
      'line-clamp-2',
    );

    await wrapper.get('[data-testid="mobile-notification-banner-card"]').trigger('click');
    expect(port.onBannerClick).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledWith('/notifications');
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-notification-banner"]').exists()).toBe(false);

    // Merged summary copy.
    setBanner({ kind: 'summary', key: 's1', count: 3 });
    await nextTick();
    expect(wrapper.get('[data-testid="mobile-notification-banner-title"]').text()).toBe(
      '收到 3 条新通知',
    );

    // Close button dismisses without navigating.
    pushSpy.mockClear();
    await wrapper.get('[data-testid="mobile-notification-banner-close"]').trigger('click');
    expect(port.dismissBanner).toHaveBeenCalledWith('s1');
    expect(pushSpy).not.toHaveBeenCalled();

    // First-time denial prompt copy and settings action.
    setBanner({ kind: 'permission-denied', key: 'permission-denied' });
    await nextTick();
    expect(wrapper.get('[data-testid="mobile-notification-banner-title"]').text()).toBe(
      '系统通知未开启，之后将通过应用内提醒通知你',
    );
    await wrapper.get('[data-testid="mobile-notification-banner-settings"]').trigger('click');
    expect(port.onBannerClick).toHaveBeenCalledWith({
      kind: 'permission-denied',
      key: 'permission-denied',
    });
  });
});

describe('MobileSettingsPage system notification row (#1690 E3-b)', () => {
  it.each([
    {
      state: 'prompt' as const,
      expectText: '开启系统通知',
      buttonTestId: 'mobile-system-notification-enable',
    },
    { state: 'granted' as const, expectText: '已开启', buttonTestId: null },
    {
      state: 'denied' as const,
      expectText: '未开启，当前使用应用内提醒',
      buttonTestId: 'mobile-system-notification-settings',
    },
    {
      state: 'blocked' as const,
      expectText: '前往系统设置',
      buttonTestId: 'mobile-system-notification-settings',
    },
    { state: 'unavailable' as const, expectText: '仅应用内提醒', buttonTestId: null },
  ])('renders the $state state correctly', async ({ state, expectText, buttonTestId }) => {
    const { port } = createFakePort(state);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/settings', component: defineComponent({ template: '<div />' }) }],
    });
    await router.push('/settings');
    await router.isReady();

    const wrapper = mount(MobileSettingsPage, {
      global: {
        plugins: [createTestI18n(), router],
        stubs: {
          UserSettingsView: defineComponent({ template: '<div data-testid="stub-settings" />' }),
        },
        provide: {
          [MOBILE_NOTIFICATION_PORT_KEY as symbol]: port,
        },
      },
    });
    await nextTick();

    const row = wrapper.get('[data-testid="mobile-system-notification-row"]');
    expect(row.attributes('data-notification-state')).toBe(state);
    expect(row.text()).toContain('系统通知');
    expect(row.text()).toContain(expectText);

    if (buttonTestId) {
      await row.get(`[data-testid="${buttonTestId}"]`).trigger('click');
      if (state === 'prompt') expect(port.requestPermission).toHaveBeenCalledTimes(1);
      else expect(port.openSettings).toHaveBeenCalledTimes(1);
    } else {
      expect(row.find('button').exists()).toBe(false);
    }
  });
});
