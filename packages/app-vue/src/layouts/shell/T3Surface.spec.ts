/** @vitest-environment happy-dom */
import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createI18n } from 'vue-i18n';
import { AIChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import T3Surface from './T3Surface.vue';

const toastInfo = vi.fn();
vi.mock('vue-sonner', () => ({ toast: { info: (...args: unknown[]) => toastInfo(...args) } }));

installShellTestCleanup();

function mountSurface(
  surface: 'chat' | 'providers' = 'chat',
  initialError?: string,
  hidden = false,
) {
  let pending: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pending.push(callback);
    return 1;
  });
  const frame = () => {
    const callbacks = pending;
    pending = [];
    callbacks.forEach((callback) => callback(0));
  };
  const host = document.createElement('div');
  if (surface === 'providers') host.setAttribute('role', 'dialog');
  document.body.append(host);
  onTestFinished(() => host.remove());
  const access = ref({ unlockState: 'UNLOCKED', profile: { profileId: 'p_A' } });
  const invoke = vi.fn(async (_channel: string, _layout: unknown) => ({ ok: true }));
  if (initialError) {
    const reply = { ok: false, error: { code: initialError } };
    invoke.mockResolvedValueOnce(reply);
  }
  const wrapper = mount(T3Surface, {
    attachTo: host,
    props: { surface, hidden },
    global: {
      provide: {
        [DESKTOP_BRIDGE_KEY as symbol]: { invoke },
        [DESKTOP_ACCESS_SNAPSHOT_KEY as symbol]: access,
      },
      plugins: [
        createI18n({
          legacy: false,
          locale: 'en',
          messages: { en: { shell: { aiView: { stableOriginNotice: 'STABLE_ORIGIN_NOTICE' } } } },
        }),
      ],
    },
  });
  const bounds = { x: 12, y: 48, width: 540, height: 600 };
  vi.spyOn(wrapper.element, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height),
  );
  frame();
  if (!hidden) {
    expect(invoke).toHaveBeenCalledWith(AIChannels.T3_VIEW, {
      surface,
      profileId: 'p_A',
      bounds,
    });
  }
  return { host, wrapper, access, invoke, bounds, frame };
}

describe('T3 native surface layout', () => {
  it('waits for first expansion and opens only the current unlocked profile', async () => {
    const { wrapper, access, invoke, bounds, frame } = mountSurface('chat', undefined, true);
    access.value.unlockState = 'LOCKED';
    await nextTick();
    access.value = { unlockState: 'UNLOCKED', profile: { profileId: 'p_B' } };
    await nextTick();
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).not.toHaveBeenCalled();
    await wrapper.setProps({ hidden: false });
    frame();
    expect(invoke).toHaveBeenCalledExactlyOnceWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_B',
      bounds,
    });
  });

  it('shows a spinner from the first frame until the native page is ready', async () => {
    const { wrapper } = mountSurface();
    expect(wrapper.find('[role="status"]').exists()).toBe(true);
    await nextTick();
    await nextTick();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
  });

  it('retries an unchanged layout after the main window becomes ready', async () => {
    vi.useFakeTimers();
    const { frame, invoke, wrapper } = mountSurface('chat', 'T3_WINDOW_PENDING');
    await vi.advanceTimersByTimeAsync(500);
    frame();
    await nextTick();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(wrapper.find('button').exists()).toBe(false);
  });

  it('cancels pending retries on hide and leaves session failures for manual retry', async () => {
    vi.useFakeTimers();
    const { frame, invoke, wrapper } = mountSurface('chat', 'T3_WINDOW_PENDING');
    await nextTick();
    await wrapper.setProps({ hidden: true });
    await vi.advanceTimersByTimeAsync(5000);
    frame();
    expect(invoke).toHaveBeenCalledTimes(2);
    const failure = { ok: false, error: { code: 'T3_UNAVAILABLE', stage: 'session' } };
    invoke.mockResolvedValueOnce(failure);
    await wrapper.setProps({ hidden: false });
    frame();
    await vi.advanceTimersByTimeAsync(5000);
    frame();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(wrapper.text()).toContain('AI 服务启动失败');
    await wrapper.get('button').trigger('click');
    frame();
    await nextTick();
    await nextTick();
    expect(wrapper.find('button').exists()).toBe(false);
  });

  it('ignores unrelated menus, hides for overlapping popovers and restores on dismissal', () => {
    const { host, invoke, bounds, frame } = mountSurface();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    host.append(menu);
    const box = vi.spyOn(menu, 'getBoundingClientRect');
    box.mockReturnValue(new DOMRect(600, 50, 200, 160));
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).toHaveBeenCalledTimes(1);
    box.mockReturnValue(new DOMRect(500, 50, 200, 160));
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
      transient: true,
    });
    menu.remove();
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds,
    });
  });

  it('publishes layout from a message task when frames and timers are suspended', async () => {
    // macOS suspends timers for occluded pages after a few minutes and never
    // delivers animation frames there. The shell renderer then stopped
    // answering the packaged smoke probe while the native view stayed alive
    // (Nightly run 52014267523), so layout publication must not rely on either.
    const { wrapper, invoke, bounds } = mountSurface();
    await nextTick();
    await nextTick();
    // A suspended renderer delivers neither rAF callbacks nor timer callbacks.
    // A queued resize must still reach the main process: the message task
    // delivers the same layout without waiting for a frame or a timer.
    const rect = vi.spyOn(wrapper.element, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0));
    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
    });
    rect.mockReturnValue(new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height));
    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds,
    });
  });

  it('keeps chat visible when a non-modal business dialog opens in its own pane', async () => {
    const { host, wrapper, invoke, frame } = mountSurface();
    await nextTick();
    await nextTick();
    const dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'false');
    host.append(dialog);
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(620, 80, 420, 360));
    window.dispatchEvent(new Event('resize'));
    frame();
    await nextTick();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    dialog.remove();
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the loaded chat behind an overlapping capsule preview until dismissal', async () => {
    const { host, wrapper, invoke, frame, bounds } = mountSurface();
    await nextTick();
    await nextTick();
    const preview = document.createElement('div');
    preview.setAttribute('role', 'dialog');
    preview.dataset.capsulePreviewContent = 'task';
    preview.dataset.side = 'bottom';
    preview.dataset.state = 'open';
    host.append(preview);
    vi.spyOn(preview, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 400, 360));
    const snapshot = { ok: true, data: 'data:image/png;base64,AA==' };
    invoke.mockResolvedValueOnce(snapshot);
    window.dispatchEvent(new Event('resize'));
    frame();
    await nextTick();
    await nextTick();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.get('img').attributes('src')).toBe(snapshot.data);
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
      captureOnly: true,
    });
    await wrapper.get('img').trigger('load');
    frame();
    expect(invoke).toHaveBeenCalledTimes(2);
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
      transient: true,
    });
    preview.remove();
    window.dispatchEvent(new Event('resize'));
    frame();
    await nextTick();
    await nextTick();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds,
    });
    expect(wrapper.find('img').exists()).toBe(false);
  });

  it('does not hide chat if the preview closes before the snapshot paints', async () => {
    const { host, wrapper, invoke, frame } = mountSurface();
    await nextTick();
    await nextTick();
    const preview = document.createElement('div');
    preview.setAttribute('role', 'menu');
    host.append(preview);
    vi.spyOn(preview, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 400, 360));
    const snapshot = { ok: true, data: 'data:image/png;base64,AA==' };
    invoke.mockResolvedValueOnce(snapshot);
    window.dispatchEvent(new Event('resize'));
    frame();
    await nextTick();
    await nextTick();
    await wrapper.get('img').trigger('load');
    frame();
    preview.remove();
    frame();
    await nextTick();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
  });

  it('shows inside its settings dialog but hides for nested modals and closing settings', () => {
    const { host, invoke, bounds, frame } = mountSurface('providers');
    const modal = document.createElement('div');
    modal.setAttribute('role', 'alertdialog');
    host.append(modal);
    vi.spyOn(modal, 'getBoundingClientRect').mockReturnValue(new DOMRect(700, 50, 200, 160));
    window.dispatchEvent(new Event('resize'));
    frame();
    modal.remove();
    window.dispatchEvent(new Event('resize'));
    frame();
    host.dataset.state = 'closed';
    window.dispatchEvent(new Event('resize'));
    frame();
    expect(invoke.mock.calls.map(([, layout]) => layout)).toEqual(
      [bounds, null, bounds, null].map((value) => ({
        surface: 'providers',
        profileId: 'p_A',
        bounds: value,
      })),
    );
  });

  it('keeps re-sampling on message tasks when the slot loses its size and returns', async () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
    const { wrapper, invoke, bounds } = mountSurface();
    await nextTick();
    await nextTick();
    const rect = vi.spyOn(wrapper.element, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0));
    window.dispatchEvent(new Event('resize'));
    for (let wait = 0; wait < 10 && invoke.mock.calls.length < 2; wait += 1) await tick();
    expect(invoke.mock.lastCall?.[1]).toEqual({
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
    });
    rect.mockReturnValue(new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height));
    for (let wait = 0; wait < 10 && invoke.mock.calls.length < 3; wait += 1) await tick();
    expect(invoke.mock.lastCall?.[1]).toEqual({ surface: 'chat', profileId: 'p_A', bounds });
  });

  it('re-samples the layout when the main process reports a native view covers the shell', async () => {
    let wake: (() => void) | undefined;
    const stop = vi.fn();
    vi.stubGlobal('memoFlowT3', {
      onLayoutWake: vi.fn((callback: () => void) => {
        wake = callback;
        return stop;
      }),
    });
    onTestFinished(() => vi.unstubAllGlobals());
    const { wrapper, invoke, bounds } = mountSurface();
    await nextTick();
    expect(wake).toBeTypeOf('function');
    const rect = vi.spyOn(wrapper.element, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0));
    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(invoke.mock.lastCall?.[1]).toEqual({
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
    });
    rect.mockReturnValue(new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height));
    wake!();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(invoke.mock.lastCall?.[1]).toEqual({ surface: 'chat', profileId: 'p_A', bounds });
    wrapper.unmount();
    expect(stop).toHaveBeenCalled();
  });

  it('undoes a show whose load finishes after an explicit hide', async () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
    let release: (() => void) | undefined;
    const { wrapper, invoke, bounds } = mountSurface();
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true });
        }),
    );
    const rect = vi.spyOn(wrapper.element, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 0, 0, 0));
    window.dispatchEvent(new Event('resize'));
    for (let wait = 0; wait < 10 && invoke.mock.calls.length < 2; wait += 1) await tick();
    expect(invoke).toHaveBeenCalledTimes(2);
    await wrapper.setProps({ hidden: true });
    release?.();
    for (let wait = 0; wait < 10; wait += 1) await tick();
    expect(invoke.mock.lastCall?.[1]).toEqual({
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
    });
    rect.mockReturnValue(new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height));
  });

  it('keeps the view hidden through resize frames and only restores the unlocked profile', async () => {
    const { wrapper, invoke, bounds, access, frame } = mountSurface();
    window.dispatchEvent(new Event('resize'));
    await wrapper.setProps({ hidden: true });
    frame();
    expect(invoke).toHaveBeenCalledTimes(2);
    access.value = { unlockState: 'LOCKED', profile: { profileId: 'p_B' } };
    await wrapper.setProps({ hidden: false });
    frame();
    expect(invoke).toHaveBeenCalledTimes(2);
    bounds.width = 920;
    access.value.unlockState = 'UNLOCKED';
    await nextTick();
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_B',
      bounds,
    });
  });

  it('ignores a stale show reply after a newer surface switch', async () => {
    const { wrapper, invoke, bounds, frame } = mountSurface();
    let releaseProviders: (() => void) | undefined;
    invoke.mockImplementation((_channel: string, layout: unknown) => {
      const data = layout as { surface?: string; bounds?: unknown } | undefined;
      if (data?.surface === 'providers' && data.bounds)
        return new Promise((resolve) => {
          releaseProviders = () => resolve({ ok: true });
        });
      return Promise.resolve({ ok: true });
    });
    await wrapper.setProps({ surface: 'providers' });
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'providers',
      profileId: 'p_A',
      bounds,
    });
    expect(releaseProviders).toBeTypeOf('function');
    await wrapper.setProps({ surface: 'chat' });
    frame();
    expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_VIEW, {
      surface: 'chat',
      profileId: 'p_A',
      bounds,
    });
    const callsBeforeLateReply = invoke.mock.calls.length;
    releaseProviders?.();
    await nextTick();
    await nextTick();
    expect(invoke).toHaveBeenCalledTimes(callsBeforeLateReply);
    expect(invoke.mock.lastCall?.[1]).toEqual({ surface: 'chat', profileId: 'p_A', bounds });
  });

  it('shows the one-time stable-origin re-pairing notice from a successful reply', async () => {
    toastInfo.mockClear();
    const { wrapper, invoke, frame } = mountSurface();
    await nextTick();
    await nextTick();
    // A plain success reply (the notice is one-time, consumed in the main
    // process) must not show anything.
    expect(toastInfo).not.toHaveBeenCalled();
    invoke.mockImplementation(async (_channel: string, layout: { surface?: string }) =>
      layout.surface === 'providers'
        ? { ok: true, data: null, notice: { code: 'T3_ORIGIN_REPAIRED' } }
        : { ok: true, data: null },
    );
    await wrapper.setProps({ surface: 'providers' });
    frame();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toastInfo).toHaveBeenCalledExactlyOnceWith('STABLE_ORIGIN_NOTICE');
  });

  it('clears transient main-process state when unmounted while covered', async () => {
    const { host, wrapper, invoke, frame } = mountSurface();
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
    await nextTick();
    await tick();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    host.append(menu);
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 400, 360));
    window.dispatchEvent(new Event('resize'));
    frame();
    await tick();
    expect(invoke.mock.lastCall?.[1]).toEqual({
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
      transient: true,
    });
    const callsBeforeUnmount = invoke.mock.calls.length;
    wrapper.unmount();
    expect(invoke).toHaveBeenCalledTimes(callsBeforeUnmount + 1);
    expect(invoke.mock.lastCall?.[1]).toEqual({
      surface: 'chat',
      profileId: 'p_A',
      bounds: null,
    });
  });
});
