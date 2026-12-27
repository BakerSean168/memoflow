import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { encodeMobilePairingInvite, createMobilePairingQrUri } from '@memoflow/desktop-contracts/mobile-pairing';
import { resolveBrowserInvite } from './platform/browser-t3';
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
    version: 1, baseUrl, environmentId: 'environment', identityId: 'owner', profileId: 'profile',
    grantId: 'grant', credential: 'test+#', expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
}

it('uses only a confirmed local or HTTPS origin and rechecks expiry before navigation', () => {
  const code = inviteFor('http://127.0.0.1:3773');
  const target = resolveBrowserInvite(createMobilePairingQrUri(code));
  expect(target.origin).toBe('http://127.0.0.1:3773');
  expect(target.pairingUrl?.()).toBe('http://127.0.0.1:3773/pair#token=test%2B%23');
  expect(resolveBrowserInvite(inviteFor('https://desktop.example')).origin).toBe('https://desktop.example');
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
