import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h, defineComponent, inject } from 'vue';
import App from './App.vue';
import { initWebRuntime, resetWebRuntimeForTests } from './platform/mobile/runtime';
import { clearServerSelection, writeServerSelection } from './platform/mobile/server-selection';

const { usePresentationBootstrapMock } = vi.hoisted(() => ({
  usePresentationBootstrapMock: vi.fn(),
}));

vi.mock('@memoflow/app-vue/web-shell-core', () => ({
  GlobalErrorBoundary: { template: '<slot />' },
  GlobalProgressBar: { template: '<div />' },
  useLocaleSync: vi.fn(),
  usePresentationBootstrap: usePresentationBootstrapMock,
  useThemeSync: vi.fn(),
}));
vi.mock('@memoflow/app-vue/web-overlays', () => ({
  GlobalOverlays: { template: '<div />' },
}));
vi.mock('@memoflow/ui-vue-shadcn/components/ui/sonner', () => ({
  Toaster: { template: '<div />' },
}));
vi.mock('@memoflow/ui-vue-shadcn/components/ui/tooltip', () => ({
  TooltipProvider: { template: '<slot />' },
}));

afterEach(() => {
  vi.clearAllMocks();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  clearServerSelection();
  resetWebRuntimeForTests();
});

it('disables AI at the Web composition root', () => {
  const route = defineComponent({
    setup() {
      const enabled = inject('memoflow.aiControlsAvailable', true);
      return () => h('main', enabled ? 'AI' : 'Business');
    },
  });
  const wrapper = mount(App, {
    global: { provide: { 'memoflow.aiControlsAvailable': true }, stubs: { RouterView: route } },
  });
  expect(wrapper.get('main').text()).toBe('Business');
  expect(usePresentationBootstrapMock).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it('skips server presentation bootstrap in bundled guest mode', async () => {
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  writeServerSelection({ kind: 'guest', baseUrl: null });
  await initWebRuntime();

  const wrapper = mount(App, {
    global: { stubs: { RouterView: { template: '<main />' } } },
  });
  expect(usePresentationBootstrapMock).not.toHaveBeenCalled();
  wrapper.unmount();
});
