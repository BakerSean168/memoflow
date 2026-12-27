import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  encodeMobilePairingInvite,
  createMobilePairingQrUri,
} from '@memoflow/desktop-contracts/mobile-pairing';
import { resolveBrowserInvite } from './platform/browser-t3';
import { h, defineComponent, inject } from 'vue';
import App from './App.vue';
import BrowserT3 from './BrowserT3.vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createI18n } from 'vue-i18n';
import { initWebRuntime, resetWebRuntimeForTests } from './platform/mobile/runtime';
import { clearServerSelection, writeServerSelection } from './platform/mobile/server-selection';

const { usePresentationBootstrapMock } = vi.hoisted(() => ({
  usePresentationBootstrapMock: vi.fn(),
}));

vi.mock('@memoflow/account-ui', () => ({
  useAuthenticationStore: () => ({ getIdentityId: 'owner' }),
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

it('provides the browser launcher without enabling native views', () => {
  const route = defineComponent({
    setup() {
      const enabled = inject('memoflow.aiControlsAvailable', true);
      const launcher = inject('memoflow.browserT3', null);
      return () => h('main', enabled ? 'AI' : launcher ? 'Browser' : 'Business');
    },
  });
  const wrapper = mount(App, {
    global: { provide: { 'memoflow.aiControlsAvailable': true }, stubs: { RouterView: route } },
  });
  expect(wrapper.get('main').text()).toBe('Browser');
  expect(usePresentationBootstrapMock).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

function inviteFor(baseUrl: string) {
  return encodeMobilePairingInvite({
    version: 1,
    baseUrl,
    environmentId: 'environment',
    identityId: 'owner',
    profileId: 'profile',
    grantId: 'grant',
    credential: 'test+#',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
}

it('uses only a confirmed local or HTTPS origin and rechecks expiry before navigation', () => {
  const code = inviteFor('http://127.0.0.1:3773');
  const target = resolveBrowserInvite(createMobilePairingQrUri(code));
  expect(target.origin).toBe('http://127.0.0.1:3773');
  expect(target.pairingUrl?.()).toBe('http://127.0.0.1:3773/pair#token=test%2B%23');
  expect(resolveBrowserInvite(inviteFor('https://desktop.example')).origin).toBe(
    'https://desktop.example',
  );
  expect(resolveBrowserInvite(inviteFor('http://192.168.1.10:3773')).error).toBe('insecure');
  expect(resolveBrowserInvite('https://not-an-invite.example').error).toBe('invalid');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  try {
    expect(target.pairingUrl?.()).toBeNull();
    expect(resolveBrowserInvite(code).error).toBe('invalid');
  } finally {
    clock.mockRestore();
  }
});

it('requires confirmation and retains only the origin for reopening', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: App }],
  });
  await router.push('/?ai=connect&keep=yes');
  const popup = vi.spyOn(window, 'open').mockReturnValue(null);
  const wrapper = mount(BrowserT3, {
    global: {
      plugins: [router, createI18n({ legacy: false, missingWarn: false, fallbackWarn: false })],
      stubs: {
        Dialog: { props: ['open'], template: '<section v-if="open"><slot /></section>' },
        DialogContent: { template: '<div><slot /></div>' },
        DialogTitle: true,
        DialogDescription: true,
      },
    },
  });
  try {
    const input = wrapper.get('input[type=password]');
    await input.setValue(inviteFor('http://192.168.1.10:3773'));
    expect(wrapper.find('[role=alert]').exists()).toBe(true);
    await input.setValue(inviteFor('http://127.0.0.1:3773'));
    expect(wrapper.get('bdi').text()).toBe('http://127.0.0.1:3773');
    expect(popup).not.toHaveBeenCalled();
    await wrapper.get('section button').trigger('click');
    expect(popup).toHaveBeenCalledWith(
      'http://127.0.0.1:3773/pair#token=test%2B%23',
      '_blank',
      'noopener,noreferrer',
    );
    expect((input.element as HTMLInputElement).value).toBe('');
    expect(wrapper.get('a').attributes('href')).toBe('http://127.0.0.1:3773');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/?keep=yes');
  } finally {
    popup.mockRestore();
    wrapper.unmount();
  }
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
