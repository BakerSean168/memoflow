/** @vitest-environment happy-dom */
import { mount, flushPromises } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import zhShell from '../../locales/zh-CN/shell';
import type { PairingScope } from '../../di/keys';
import type {
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
} from './mobile-t3-webview-port';
import { createEmptyMobileT3Snapshot } from './mobile-t3-workspace';
import MobileT3Workspace from './MobileT3Workspace.vue';

const SCOPE: PairingScope = {
  serverOrigin: 'https://memoflow.example.test',
  identityId: 'account-1',
};

const CONNECTED_SESSION = {
  mode: 'browser-session' as const,
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'b-123456',
  grantId: 'grant-a',
  profileName: 'memoflow_t3_b-123456',
  label: 'Desktop A',
  canRecover: true,
};

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: { 'zh-CN': { shell: zhShell } },
});

function createPortMock(
  initial: MobileT3WebViewLifecycleSnapshot,
  options: { hasOpenInstance?: boolean } = {},
) {
  let openInstance = options.hasOpenInstance ?? false;
  let current = initial;
  const port: MobileT3WebViewPort = {
    getSnapshot: () => current,
    subscribe: () => () => {},
    hydrate: vi.fn(async () => current),
    pair: vi.fn(async () => current),
    connect: vi.fn(async (_scope, openOptions) => {
      openInstance = true;
      current = { ...current, state: 'connected', visible: openOptions?.visible ?? true };
      return current;
    }),
    reconnect: vi.fn(async () => current),
    retry: vi.fn(async () => current),
    disconnect: vi.fn(async () => current),
    revoke: vi.fn(async () => ({ remote: 'revoked' as const, snapshot: current })),
    flushPendingRevoke: vi.fn(async () => 'none' as const),
    handleIdentitySwitch: vi.fn(async () => current),
    show: vi.fn(async () => {
      current = { ...current, visible: true };
    }),
    hide: vi.fn(async () => {
      current = { ...current, visible: false };
    }),
    updateBounds: vi.fn(async () => undefined),
    goBack: vi.fn(async () => ({ handled: true, canGoBack: false })),
    clearProfile: vi.fn(async () => ({
      cleared: true,
      profileName: 'memoflow_t3_b-123456',
      isolated: true,
      supported: true,
    })),
    hasOpenInstance: () => openInstance,
    markContainerReady: vi.fn(),
    setContainerBoundsProvider: vi.fn(),
  };
  return port;
}

function stubSlotRect(wrapper: ReturnType<typeof mount>, rect: Partial<DOMRect>) {
  const slot = wrapper.find('[data-testid="mobile-t3-workspace-slot"]');
  vi.spyOn(slot.element, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 44,
    left: 0,
    top: 44,
    width: 390,
    height: 700,
    right: 390,
    bottom: 744,
    toJSON: () => ({}),
    ...rect,
  } as DOMRect);
}

describe('MobileT3Workspace.vue', () => {
  it('calls connect() for a hydrated recoverable binding (not show()) once bounds are valid', async () => {
    const snapshot: MobileT3WebViewLifecycleSnapshot = {
      ...createEmptyMobileT3Snapshot(),
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: false,
    };
    const port = createPortMock(snapshot, { hasOpenInstance: false });
    const wrapper = mount(MobileT3Workspace, {
      props: { port, scope: SCOPE, snapshot, active: true },
      global: { plugins: [i18n] },
    });
    stubSlotRect(wrapper, { left: 0, top: 44, width: 390, height: 700 });
    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flushPromises();

    expect(port.connect).toHaveBeenCalledWith(SCOPE, {
      bounds: { x: 0, y: 44, width: 390, height: 700 },
      visible: true,
    });
    expect(port.markContainerReady).toHaveBeenCalledWith(true);
    expect(port.setContainerBoundsProvider).toHaveBeenCalledWith(expect.any(Function));
    expect(port.show).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(port.markContainerReady).toHaveBeenCalledWith(false);
    expect(port.setContainerBoundsProvider).toHaveBeenCalledWith(null);
  });

  it('calls updateBounds + show() without reconnecting for an opened-but-hidden instance', async () => {
    const snapshot: MobileT3WebViewLifecycleSnapshot = {
      ...createEmptyMobileT3Snapshot(),
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: false,
    };
    const port = createPortMock(snapshot, { hasOpenInstance: true });
    const wrapper = mount(MobileT3Workspace, {
      props: { port, scope: SCOPE, snapshot, active: true },
      global: { plugins: [i18n] },
    });
    stubSlotRect(wrapper, { left: 0, top: 48, width: 390, height: 680 });
    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flushPromises();

    expect(port.connect).not.toHaveBeenCalled();
    expect(port.updateBounds).toHaveBeenCalledWith({ x: 0, y: 48, width: 390, height: 680 });
    expect(port.show).toHaveBeenCalledTimes(1);

    // Hides when an overlay opens, preserves instance.
    await wrapper.setProps({ overlayOpen: true });
    await flushPromises();
    expect(port.hide).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('renders status cards for disconnected, network-error and pending-revoke states', async () => {
    const port = createPortMock({
      ...createEmptyMobileT3Snapshot(),
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: false,
    });
    const wrapper = mount(MobileT3Workspace, {
      props: {
        port,
        scope: SCOPE,
        snapshot: {
          ...createEmptyMobileT3Snapshot(),
          state: 'connected',
          session: CONNECTED_SESSION,
          visible: false,
        },
        disconnected: true,
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('[data-testid="mobile-t3-workspace-reconnect"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-t3-workspace-unpair"]').exists()).toBe(true);
    await wrapper.find('[data-testid="mobile-t3-workspace-reconnect"]').trigger('click');
    expect(wrapper.emitted('reconnect')).toHaveLength(1);

    await wrapper.setProps({
      disconnected: false,
      snapshot: {
        ...createEmptyMobileT3Snapshot(),
        state: 'connected',
        session: CONNECTED_SESSION,
        visible: false,
        error: {
          reason: 'network-unreachable',
          message: 'offline',
          retryable: true,
          requiresRescan: false,
        },
      },
    });
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-t3-workspace-retry"]').exists()).toBe(true);
    await wrapper.find('[data-testid="mobile-t3-workspace-retry"]').trigger('click');
    expect(wrapper.emitted('retry')).toHaveLength(1);

    await wrapper.setProps({
      snapshot: {
        ...createEmptyMobileT3Snapshot(),
        state: 'pending-revoke',
        requiresRescan: true,
        error: {
          reason: 'revoke-pending',
          message: 'pending',
          retryable: true,
          requiresRescan: true,
        },
      },
    });
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-t3-workspace-retry-revoke"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-t3-workspace-rescan"]').exists()).toBe(true);
    await wrapper.find('[data-testid="mobile-t3-workspace-retry-revoke"]').trigger('click');
    expect(wrapper.emitted('retry-revoke')).toHaveLength(1);
    wrapper.unmount();
  });

  it('delegates goBack() only when active and no overlay covers the workspace', async () => {
    const snapshot: MobileT3WebViewLifecycleSnapshot = {
      ...createEmptyMobileT3Snapshot(),
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: true,
      canGoBack: true,
    };
    const port = createPortMock(snapshot, { hasOpenInstance: true });
    const wrapper = mount(MobileT3Workspace, {
      props: { port, scope: SCOPE, snapshot, active: true, overlayOpen: false },
      global: { plugins: [i18n] },
    });
    expect(await (wrapper.vm as unknown as { goBack(): Promise<boolean> }).goBack()).toBe(true);
    expect(port.goBack).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ overlayOpen: true });
    expect(await (wrapper.vm as unknown as { goBack(): Promise<boolean> }).goBack()).toBe(false);
    expect(port.goBack).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('emits keyboard state changes upward and hides on unmount without disconnecting', async () => {
    const snapshot: MobileT3WebViewLifecycleSnapshot = {
      ...createEmptyMobileT3Snapshot(),
      state: 'connected',
      session: CONNECTED_SESSION,
      visible: true,
      keyboard: { visible: false, height: 0, heightPx: 0 },
    };
    const port = createPortMock(snapshot, { hasOpenInstance: true });
    const wrapper = mount(MobileT3Workspace, {
      props: { port, scope: SCOPE, snapshot, active: true },
      global: { plugins: [i18n] },
    });
    await wrapper.setProps({
      snapshot: { ...snapshot, keyboard: { visible: true, height: 280, heightPx: 840 } },
    });
    await nextTick();
    expect(wrapper.emitted('update:keyboard-open')?.at(-1)).toEqual([true]);

    wrapper.unmount();
    expect(port.hide).toHaveBeenCalled();
    expect(port.disconnect).not.toHaveBeenCalled();
    expect(port.revoke).not.toHaveBeenCalled();
  });
});
