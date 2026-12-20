/** @vitest-environment happy-dom */
import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import T3Surface from './T3Surface.vue';

installShellTestCleanup();

function mountSurface(surface: 'chat' | 'providers' = 'chat', initialError?: string) {
  let pending: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pending = callback;
    return 1;
  });
  const frame = () => {
    const callback = pending;
    pending = undefined;
    callback?.(0);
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
    props: { surface },
    global: {
      provide: {
        [DESKTOP_BRIDGE_KEY as symbol]: { invoke },
        [DESKTOP_ACCESS_SNAPSHOT_KEY as symbol]: access,
      },
    },
  });
  const bounds = { x: 12, y: 48, width: 540, height: 600 };
  vi.spyOn(wrapper.element, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height),
  );
  frame();
  expect(invoke).toHaveBeenCalledWith(AIChannels.T3_VIEW, {
    surface,
    profileId: 'p_A',
    bounds,
  });
  return { host, wrapper, access, invoke, bounds, frame };
}

describe('T3 native surface layout', () => {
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
});
