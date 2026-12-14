// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginChannels } from '@memoflow/desktop-contracts';
import PluginHostView from './PluginHostView.vue';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn(),
  off: vi.fn(),
}));
vi.mock('../platform/electron-bridge', () => ({ requireElectronBridge: () => bridge }));
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { pluginId: 'demo' }, path: '/plugins/demo' }),
}));
vi.mock('./plugin-navigation', () => ({
  pluginNavigation: () => ({ resolvePluginIdForPath: async () => undefined }),
}));

const descriptor = {
  session: 'session-1',
  protocolVersion: 1,
  plugin: { id: 'demo', version: '1.0.0' },
  generation: 1,
  url: 'about:blank',
  capabilities: [],
  datasets: [],
  selection: { revision: 0, items: [] },
};

describe('plugin host initialization timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.defineProperty(window.HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get: () => ({ closed: false, postMessage: vi.fn() }),
    });
    bridge.invoke.mockImplementation(async (channel: unknown) => {
      if (channel === PluginChannels.UI_OPEN_SESSION) return { ok: true, session: descriptor };
      if (channel === PluginChannels.CARDS_READ) return { ok: true, cards: [] };
      return undefined;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['timeout', 'missing frame'])(
    'ignores a late %s close after reactivation',
    async (failure) => {
      let release!: () => void;
      const closing = new Promise<void>((resolve) => {
        release = resolve;
      });
      let opens = 0;
      bridge.invoke.mockImplementation(async (channel: unknown) => {
        if (channel === PluginChannels.UI_OPEN_SESSION) {
          return { ok: true, session: { ...descriptor, session: 'session-' + ++opens } };
        }
        if (channel === PluginChannels.CARDS_READ) return { ok: true, cards: [] };
        if (channel === PluginChannels.UI_CLOSE_SESSION) return closing;
        return undefined;
      });
      Object.defineProperty(window.HTMLIFrameElement.prototype, 'contentWindow', {
        configurable: true,
        get: () =>
          failure === 'missing frame' && opens === 1
            ? null
            : { closed: false, postMessage: vi.fn() },
      });
      const visible = ref(true);
      const wrapper = mount(
        defineComponent({
          setup: () => () =>
            h(KeepAlive, null, { default: () => (visible.value ? h(PluginHostView) : null) }),
        }),
      );
      await flushPromises();
      if (failure === 'timeout') await vi.advanceTimersByTimeAsync(15_000);
      expect(bridge.invoke).toHaveBeenCalledWith(PluginChannels.UI_CLOSE_SESSION, {
        session: 'session-1',
      });
      visible.value = false;
      await nextTick();
      visible.value = true;
      await flushPromises();
      expect(opens).toBe(2);
      release();
      await flushPromises();
      expect(wrapper.find('iframe').exists()).toBe(true);
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(bridge.invoke).not.toHaveBeenCalledWith(PluginChannels.UI_CLOSE_SESSION, {
        session: 'session-2',
      });
      wrapper.unmount();
    },
  );

  it('closes the bridge session and unloads the iframe on timeout, then offers retry', async () => {
    const wrapper = mount(PluginHostView);
    await flushPromises();
    expect(wrapper.find('iframe').exists()).toBe(true);

    await vi.advanceTimersByTimeAsync(15_000);
    await flushPromises();
    await nextTick();

    expect(bridge.invoke).toHaveBeenCalledWith(PluginChannels.UI_CLOSE_SESSION, {
      session: 'session-1',
    });
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.text()).toContain('PLUGIN_UI_INITIALIZATION_TIMEOUT');

    await wrapper.find('.plugin-host__retry').trigger('click');
    await flushPromises();
    const opens = bridge.invoke.mock.calls.filter(
      ([channel]) => channel === PluginChannels.UI_OPEN_SESSION,
    );
    expect(opens).toHaveLength(2);
    expect(wrapper.find('iframe').exists()).toBe(true);
    wrapper.unmount();
  });
});
