import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h, defineComponent, inject } from 'vue';
import App from './App.vue';

vi.mock('@memoflow/app-vue/web-shell-core', () => ({
  GlobalErrorBoundary: { template: '<slot />' },
  GlobalProgressBar: { template: '<div />' },
  useLocaleSync: vi.fn(),
  usePresentationBootstrap: vi.fn(),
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
  wrapper.unmount();
});
