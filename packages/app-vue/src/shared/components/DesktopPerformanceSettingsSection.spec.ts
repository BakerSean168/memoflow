import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it, vi } from 'vitest';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { DesktopPerformanceService } from '@memoflow/app-vue/di';
import {
  resolveMemoryPolicyTimings,
  type DesktopPerformanceSnapshot,
} from '@memoflow/desktop-contracts';
import { DESKTOP_PERFORMANCE_SERVICE_KEY } from '../../di/keys';
import enSetting from '../../locales/en-US/setting';
import zhSetting from '../../locales/zh-CN/setting';
import DesktopPerformanceSettingsSection from './DesktopPerformanceSettingsSection.vue';

const initial = (): DesktopPerformanceSnapshot => ({
  memoryPolicy: 'balanced',
  timings: resolveMemoryPolicyTimings('balanced'),
});

function harness(locale = 'en-US') {
  let listener: (snapshot: DesktopPerformanceSnapshot) => void = () => {};
  const off = vi.fn();
  const service: DesktopPerformanceService & {
    get: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
  } = {
    get: vi.fn(async () => ok(initial())),
    update: vi.fn(async () =>
      ok({
        success: true,
        snapshot: {
          memoryPolicy: 'memory-saver' as const,
          timings: resolveMemoryPolicyTimings('memory-saver'),
        },
      }),
    ),
    subscribe: vi.fn((fn: typeof listener) => {
      listener = fn;
      return off;
    }),
  };
  const mountWith = (svc: DesktopPerformanceService) =>
    mount(DesktopPerformanceSettingsSection, {
      global: {
        plugins: [
          createI18n({
            legacy: false,
            locale,
            messages: { 'en-US': { setting: enSetting }, 'zh-CN': { setting: zhSetting } },
          }),
        ],
        provide: { [DESKTOP_PERFORMANCE_SERVICE_KEY as symbol]: svc },
      },
    });
  const wrapper = mountWith(service);
  return {
    wrapper,
    service,
    off,
    mountWith,
    emit: (value: DesktopPerformanceSnapshot) => listener(value),
  };
}

describe('DesktopPerformanceSettingsSection', () => {
  it.each(['en-US', 'zh-CN'])(
    'loads the device-level policy, timings and notes and localizes them (%s)',
    async (locale) => {
      const h = harness(locale);
      await flushPromises();
      expect(h.wrapper.text()).not.toContain('setting.memoryPolicy');
      expect(h.wrapper.text()).not.toContain('setting.groups.performance');
      expect(h.wrapper.get('[data-testid="performance-timing-settings"]').text()).toMatch(
        locale === 'en-US' ? /60 sec/ : /60 秒/,
      );
      expect(h.wrapper.get('[data-testid="performance-timing-chat"]').text()).toMatch(
        locale === 'en-US' ? /15 min/ : /15 分钟/,
      );
      expect(h.wrapper.get('[data-testid="performance-timing-tray"]').text()).toMatch(
        locale === 'en-US' ? /15 min/ : /15 分钟/,
      );
      expect(h.wrapper.get('[data-testid="performance-conditions"]').text()).toMatch(
        locale === 'en-US' ? /draft/ : /草稿/,
      );
      h.wrapper.unmount();
      expect(h.off).toHaveBeenCalledOnce();
    },
  );

  it('updates the policy, shows the selected timings and follows changed events', async () => {
    const h = harness();
    await flushPromises();
    await h.wrapper.get('[data-testid="memory-policy-memory-saver"]').trigger('click');
    await flushPromises();
    expect(h.service.update).toHaveBeenCalledWith({ memoryPolicy: 'memory-saver' });
    expect(h.wrapper.get('[data-testid="performance-timing-settings"]').text()).toContain('30 sec');
    expect(h.wrapper.get('[data-testid="performance-timing-chat"]').text()).toContain('5 min');
    expect(h.wrapper.get('[data-testid="performance-timing-tray"]').text()).toContain('5 min');
    await h.wrapper.get('[data-testid="memory-policy-memory-saver"]').trigger('click');
    await flushPromises();
    expect(h.service.update).toHaveBeenCalledTimes(1);

    h.emit({
      memoryPolicy: 'performance',
      timings: resolveMemoryPolicyTimings('performance'),
    });
    await flushPromises();
    expect(h.wrapper.get('[data-testid="performance-timing-settings"]').text()).toContain('Off');
    expect(h.wrapper.get('[data-testid="performance-timing-chat"]').text()).toContain('Off');
    expect(h.wrapper.get('[data-testid="performance-timing-tray"]').text()).toContain('Off');
    h.wrapper.unmount();
  });

  it('keeps the actual policy and reports a write failure', async () => {
    const h = harness();
    await flushPromises();
    h.service.update.mockResolvedValueOnce(ok({ success: false, snapshot: initial() }));
    await h.wrapper.get('[data-testid="memory-policy-memory-saver"]').trigger('click');
    await flushPromises();
    expect(h.wrapper.get('[data-testid="performance-error"]').text()).toContain('Could not save');
    expect(h.wrapper.get('[data-testid="performance-timing-settings"]').text()).toContain('60 sec');
    h.wrapper.unmount();
  });

  it('re-reads actual state after a transport failure and shows a load error when unavailable', async () => {
    const h = harness();
    await flushPromises();
    h.service.update.mockRejectedValueOnce(new Error('IPC disconnected'));
    await h.wrapper.get('[data-testid="memory-policy-performance"]').trigger('click');
    await flushPromises();
    expect(h.service.get).toHaveBeenCalledTimes(2);
    expect(h.wrapper.get('[data-testid="performance-error"]').text()).toContain('Could not save');
    expect(h.wrapper.get('[data-testid="performance-timing-settings"]').text()).toContain('60 sec');

    const failed = h.mountWith({
      get: vi.fn(async () => fail({ code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' })),
      update: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    });
    await flushPromises();
    expect(failed.get('[data-testid="performance-load-error"]').text()).toContain('Could not load');
    failed.unmount();
    h.wrapper.unmount();
  });
});
