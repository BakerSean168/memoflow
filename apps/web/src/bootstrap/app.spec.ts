import type { CloudSessionClientPort } from '@memoflow/cloud-auth-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const app = {
    use: vi.fn(),
    mount: vi.fn(),
  };
  const pinia = {
    use: vi.fn(),
  };
  const router = {
    beforeEach: vi.fn(),
    afterEach: vi.fn(),
  };
  const notificationHook = {
    start: vi.fn(),
  };
  const serverStateRuntime = {
    queryClient: {},
    dispatcher: { invalidate: vi.fn(async () => undefined) },
    dispose: vi.fn(),
    clearIdentity: vi.fn(),
  };
  const sseSource = {
    start: vi.fn(),
    stop: vi.fn(),
  };
  const authStore = {
    isAuthenticated: true,
    getIdentityId: 'cloud-1',
    setIsInitializing: vi.fn(),
    hydrateCloudSession: vi.fn(),
    reset: vi.fn(),
  };

  return {
    app,
    pinia,
    router,
    notificationHook,
    serverStateRuntime,
    sseSource,
    authStore,
    createApp: vi.fn(() => app),
    createPinia: vi.fn(() => pinia),
    createAppRouter: vi.fn(() => router),
    useAuthenticationStore: vi.fn(() => authStore),
    getSession: vi.fn<CloudSessionClientPort['getSession']>(async () => ({
      ok: true,
      data: {
        account: { id: 'cloud-1', email: 'a@example.com', name: 'A', emailVerified: true },
        session: { id: 'session-1', expiresAt: '2099-01-01T00:00:00.000Z' },
      },
    })),
    offlineInit: vi.fn(),
    guestMergeCheckAfterMount: vi.fn(async () => undefined),
    getMobileGuestMergeController: vi.fn(),
    usePresentationPreferenceStore: vi.fn(() => ({
      theme: 'dark',
      // Stored follow-system marker; i18n must consume the resolved value.
      locale: 'system',
      resolvedLocale: 'zh-CN',
      accent: 'violet',
    })),
    applyThemeMode: vi.fn(),
    installSettingUiHost: vi.fn(() => ({})),
    applyAccent: vi.fn((accent: string) => {
      document.documentElement.dataset.accent = accent;
    }),
    presentWebLiveNotification: vi.fn(),
    executeWebNotificationAction: vi.fn(async () => ({
      ok: true,
      data: {
        interaction: {
          outcome: 'accepted',
        },
      },
    })),
    createNotificationStartupHook: vi.fn(() => notificationHook),
    installWebServerStateRuntime: vi.fn(() => serverStateRuntime),
    getWebServerStateRuntime: vi.fn(() => serverStateRuntime),
    registerWebServerStateSource: vi.fn(),
    isWebServerStateDisposed: vi.fn(() => false),
    registerWebServerStateStartupCancel: vi.fn(),
    createNotificationSseInvalidationSource: vi.fn(() => sseSource),
    createI18nPlugin: vi.fn(() => ({ name: 'i18n-plugin' })),
    loadLocaleMessages: vi.fn(async () => ({ hello: 'world' })),
    translateMessageKey: vi.fn((key: string) =>
      key === 'aiAssistant.chatPage.title' ? 'AI Workspace' : key,
    ),
    progressStart: vi.fn(),
    progressDone: vi.fn(),
    requestIdleCallback: vi.fn((cb: IdleRequestCallback) => {
      cb({
        didTimeout: false,
        timeRemaining: () => 0,
      } as IdleDeadline);
      return 1;
    }),
  };
});

vi.mock('vue', () => ({
  createApp: mocks.createApp,
}));

vi.mock('pinia', () => ({
  createPinia: mocks.createPinia,
}));

vi.mock('pinia-plugin-persistedstate', () => ({
  default: 'persisted-plugin',
}));

vi.mock('@memoflow/assets', () => ({
  APP_TITLE_NAME: 'MemoFlow',
}));

vi.mock('@memoflow/app-vue/web-bootstrap', () => ({
  createAppRouter: mocks.createAppRouter,
  useAuthenticationStore: mocks.useAuthenticationStore,
  applyAccent: mocks.applyAccent,
  applyThemeMode: mocks.applyThemeMode,
  presentWebLiveNotification: mocks.presentWebLiveNotification,
  usePresentationPreferenceStore: mocks.usePresentationPreferenceStore,
}));

vi.mock('@memoflow/app-vue/di', () => ({
  installSettingUiHost: mocks.installSettingUiHost,
}));

vi.mock('@memoflow/app-vue', () => ({
  createNotificationStartupHook: mocks.createNotificationStartupHook,
  createNotificationSseInvalidationSource: mocks.createNotificationSseInvalidationSource,
}));

vi.mock('@memoflow/cloud-auth', () => ({
  createCloudAuthHttpClient: vi.fn(() => ({ getSession: mocks.getSession })),
}));

vi.mock('@memoflow/app-vue/web-i18n', () => ({
  createI18nPlugin: mocks.createI18nPlugin,
  loadLocaleMessages: mocks.loadLocaleMessages,
  translateMessageKey: mocks.translateMessageKey,
}));

vi.mock('@memoflow/ui-vue-shadcn/composables/useProgressBar', () => ({
  progressStart: mocks.progressStart,
  progressDone: mocks.progressDone,
}));

vi.mock('../App.vue', () => ({
  default: { name: 'WebAppRoot' },
}));

vi.mock('../platform/mobile/offline/runtime', () => ({
  initMobileTaskOffline: mocks.offlineInit,
}));

vi.mock('../platform/di-app', () => ({
  installAppServices: { name: 'install-app-services' },
  bindMobileSessionInvalidation: vi.fn(),
  executeWebNotificationAction: mocks.executeWebNotificationAction,
  getMobileGuestMergeController: mocks.getMobileGuestMergeController,
}));

vi.mock('../platform/server-state', () => ({
  installWebServerStateRuntime: mocks.installWebServerStateRuntime,
  getWebServerStateRuntime: mocks.getWebServerStateRuntime,
  registerWebServerStateSource: mocks.registerWebServerStateSource,
  isWebServerStateDisposed: mocks.isWebServerStateDisposed,
  registerWebServerStateStartupCancel: mocks.registerWebServerStateStartupCancel,
}));

describe('bootstrapMainApp', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    Object.assign(mocks.app, {
      use: vi.fn(),
      mount: vi.fn(),
    });
    Object.assign(mocks.pinia, {
      use: vi.fn(),
    });
    Object.assign(mocks.router, {
      beforeEach: vi.fn(),
      afterEach: vi.fn(),
    });
    Object.assign(mocks.notificationHook, {
      start: vi.fn(),
    });
    Object.assign(mocks.authStore, {
      isAuthenticated: true,
      setIsInitializing: vi.fn(),
      hydrateCloudSession: vi.fn(),
      reset: vi.fn(),
    });
    mocks.getMobileGuestMergeController.mockReturnValue({
      checkAfterMount: mocks.guestMergeCheckAfterMount,
    });
    document.documentElement.lang = '';
    delete document.documentElement.dataset.accent;
    document.title = '';
    localStorage.clear();
    document.getElementById('app')?.remove();
    Object.defineProperty(window, 'requestIdleCallback', {
      configurable: true,
      value: mocks.requestIdleCallback,
    });
  });

  afterEach(() => {
    delete (window as Window & { requestIdleCallback?: IdleRequestCallback }).requestIdleCallback;
    document.getElementById('app')?.remove();
    vi.unstubAllGlobals();
  });

  it('bootstraps the web app and schedules startup hooks through requestIdleCallback', async () => {
    const { bootstrapMainApp } = await import('./app');

    await bootstrapMainApp();

    expect(mocks.createApp).toHaveBeenCalledTimes(1);
    expect(mocks.createPinia).toHaveBeenCalledTimes(1);
    expect(mocks.pinia.use).toHaveBeenCalledWith('persisted-plugin');
    expect(mocks.applyThemeMode).toHaveBeenCalledWith('dark', expect.anything());
    // Persisted accent is applied to the document root before the app mounts.
    expect(mocks.applyAccent).toHaveBeenCalledWith('violet');
    expect(document.documentElement.dataset.accent).toBe('violet');
    expect(mocks.applyAccent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.app.mount.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(mocks.loadLocaleMessages).toHaveBeenCalledWith('zh-CN');
    expect(mocks.loadLocaleMessages).not.toHaveBeenCalledWith('system');
    expect(mocks.createI18nPlugin).toHaveBeenCalledWith('zh-CN', { hello: 'world' });
    expect(mocks.createAppRouter).toHaveBeenCalledTimes(1);
    expect(mocks.authStore.setIsInitializing).toHaveBeenCalledWith(true);
    expect(mocks.authStore.hydrateCloudSession).toHaveBeenCalledTimes(1);
    expect(mocks.app.mount).toHaveBeenCalledWith('#app');
    expect(mocks.requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(mocks.notificationHook.start).toHaveBeenCalledTimes(1);
    // Server-state runtime installed after identity is known (plan §3.1/§3.6).
    expect(mocks.installWebServerStateRuntime).toHaveBeenCalledWith(mocks.app);
    // Web-only SSE invalidation source started alongside the eventBus hook (Step 3).
    expect(mocks.createNotificationSseInvalidationSource).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining('/api/v1/notifications/sse'),
        presentInAppDispatch: expect.any(Function),
      }),
    );
    expect(mocks.sseSource.start).toHaveBeenCalledTimes(1);

    // Deferred startup is registered with a cancellable handle (P2-5).
    expect(mocks.registerWebServerStateStartupCancel).toHaveBeenCalledTimes(1);

    // SSE cursor is scoped by identity (P2-5): writing under the identity key round-trips.
    const sseOptions = mocks.createNotificationSseInvalidationSource.mock.calls[0]?.[0] as {
      cursorStore: { get(): string | undefined; set(cursor: string): void };
      presentInAppDispatch(event: unknown): void;
    };
    const liveEvent = { id: 'n-live', title: 'Stand & Move' };
    sseOptions.presentInAppDispatch(liveEvent);
    expect(mocks.presentWebLiveNotification).toHaveBeenCalledWith(
      liveEvent,
      expect.objectContaining({
        executeAction: mocks.executeWebNotificationAction,
        onActionSettled: expect.any(Function),
        translate: mocks.translateMessageKey,
      }),
    );
    const presenterOptions = mocks.presentWebLiveNotification.mock.calls[0]?.[1] as {
      onActionSettled?: (request: { notificationId: string; actionKey: string }) => void;
    };
    presenterOptions.onActionSettled?.({
      notificationId: 'n-live',
      actionKey: 'complete',
    });
    expect(mocks.serverStateRuntime.dispatcher.invalidate).toHaveBeenCalledWith({
      target: 'notification',
      identityScope: 'cloud-1',
      source: 'mutation',
      entityId: 'n-live',
    });
    const identityCursorKey = `memoflow:notifications:sse-cursor:${mocks.authStore.getIdentityId ?? ''}`;
    sseOptions.cursorStore.set('cursor-1');
    expect(localStorage.getItem(identityCursorKey)).toBe('cursor-1');
    expect(sseOptions.cursorStore.get()).toBe('cursor-1');
    localStorage.removeItem(identityCursorKey);

    const afterEachHandler = mocks.router.afterEach.mock.calls[0]?.[0];
    expect(afterEachHandler).toBeTypeOf('function');
    afterEachHandler({ meta: { title: 'aiAssistant.chatPage.title' } });
    expect(document.title).toBe('AI Workspace - MemoFlow');

    afterEachHandler({ meta: { title: 'Inbox' } });

    expect(mocks.progressDone).toHaveBeenCalledTimes(2);
    expect(document.title).toBe('Inbox - MemoFlow');
  }, 15_000);

  it('opens Task after an offline bundled restart', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        SecureStoragePlugin: {
          get: async ({ key }: { key: string }) => ({ value: values.get(key) }),
          set: async ({ key, value }: { key: string; value: string }) => {
            values.set(key, value);
          },
          remove: async ({ key }: { key: string }) => {
            values.delete(key);
          },
        },
      },
    });
    try {
      const { initWebRuntime } = await import('../platform/mobile/runtime');
      const { initMobileTaskOffline } = await import('../platform/mobile/offline/runtime');
      const { bootstrapMainApp } = await import('./app');
      await (await initWebRuntime()).persistToken('session-a');
      await bootstrapMainApp();
      vi.clearAllMocks();
      mocks.getSession.mockResolvedValueOnce({
        ok: false,
        error: { code: 'NETWORK_ERROR', message: 'offline' },
      });
      await bootstrapMainApp();
      expect(mocks.authStore.hydrateCloudSession).toHaveBeenCalledWith(
        expect.objectContaining({ account: expect.objectContaining({ id: 'cloud-1' }) }),
      );
      expect(mocks.offlineInit.mock.calls[0]?.[0].localRemindersEnabled).toBe(true);
      expect(vi.mocked(initMobileTaskOffline).mock.calls[0]?.[0].getIdentityId()).toBe('cloud-1');
      expect(mocks.app.mount).toHaveBeenCalledWith('#app');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not install the server-state runtime when the cloud session fails', async () => {
    mocks.getSession.mockResolvedValueOnce({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'offline' },
    });

    const { bootstrapMainApp } = await import('./app');
    await bootstrapMainApp();

    expect(mocks.authStore.reset).toHaveBeenCalledTimes(1);
    expect(mocks.installWebServerStateRuntime).not.toHaveBeenCalled();
  }, 15_000);

  it('boots bundled guest mode without account requests, cloud session or SSE', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    localStorage.setItem(
      'memoflow.mobile.server-selection',
      JSON.stringify({ kind: 'guest', baseUrl: null }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mocks.authStore.isAuthenticated = false;
    mocks.offlineInit.mockResolvedValueOnce({
      startupTiming: { dbFilename: 'guest.sqlite' },
    } as never);
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const { bootstrapMainApp } = await import('./app');
    await bootstrapMainApp();

    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.authStore.hydrateCloudSession).not.toHaveBeenCalled();
    expect(mocks.authStore.isAuthenticated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.createAppRouter).toHaveBeenCalledTimes(1);
    const routerOptions = mocks.createAppRouter.mock.calls[0]?.[0] as {
      canAccessApp?: () => boolean;
    };
    expect(routerOptions.canAccessApp?.()).toBe(true);
    expect(mocks.installWebServerStateRuntime).toHaveBeenCalledWith(
      mocks.app,
      expect.objectContaining({ identityScope: expect.any(Function) }),
    );
    const offlineOptions = mocks.offlineInit.mock.calls[0]?.[0] as {
      profile: string;
      getIdentityId: () => string;
    };
    expect(mocks.offlineInit.mock.calls[0]?.[0].localRemindersEnabled).toBe(true);
    const serviceIndex = mocks.app.use.mock.calls.findIndex(
      ([plugin]) => (plugin as { name?: string }).name === 'install-app-services',
    );
    expect(serviceIndex).toBeGreaterThanOrEqual(0);
    expect(mocks.app.use.mock.invocationCallOrder[serviceIndex]).toBeLessThan(
      mocks.offlineInit.mock.invocationCallOrder[0]!,
    );
    expect(offlineOptions.profile).toMatch(/^guest-/);
    expect(offlineOptions.getIdentityId()).toMatch(/^local-guest:/);
    expect(mocks.app.mount).toHaveBeenCalledWith('#app');
    expect(mocks.createNotificationSseInvalidationSource).not.toHaveBeenCalled();
    expect(mocks.sseSource.start).not.toHaveBeenCalled();
    expect(mocks.guestMergeCheckAfterMount).not.toHaveBeenCalled();
  }, 15_000);

  it('triggers the guest merge post-mount check once for bundled authenticated sessions', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        SecureStoragePlugin: {
          get: async ({ key }: { key: string }) => ({ value: values.get(key) }),
          set: async ({ key, value }: { key: string; value: string }) => {
            values.set(key, value);
          },
          remove: async ({ key }: { key: string }) => {
            values.delete(key);
          },
        },
      },
    });
    localStorage.setItem(
      'memoflow.mobile.server-selection',
      JSON.stringify({ kind: 'official', baseUrl: 'https://memoflow.bakersean.top' }),
    );
    mocks.offlineInit.mockResolvedValueOnce({
      startupTiming: { dbFilename: 'cloud.sqlite' },
    } as never);
    const { initWebRuntime } = await import('../platform/mobile/runtime');
    await (await initWebRuntime()).persistToken('session-a');
    const { bootstrapMainApp } = await import('./app');
    await bootstrapMainApp();
    expect(mocks.app.mount).toHaveBeenCalledWith('#app');
    expect(mocks.guestMergeCheckAfterMount).toHaveBeenCalledTimes(1);
    expect(mocks.app.mount.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.guestMergeCheckAfterMount.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  }, 15_000);

  it('shows an explicit guest runtime failure and never falls back to HTTP', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    localStorage.setItem(
      'memoflow.mobile.server-selection',
      JSON.stringify({ kind: 'guest', baseUrl: null }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mocks.authStore.isAuthenticated = false;
    mocks.offlineInit.mockRejectedValueOnce(new Error('sqlite open failed'));
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    const { bootstrapMainApp } = await import('./app');
    await bootstrapMainApp();

    expect(mocks.app.mount).not.toHaveBeenCalled();
    const failure = document.querySelector('[data-testid="guest-runtime-error"]');
    expect(failure).not.toBeNull();
    expect(failure?.getAttribute('role')).toBe('alert');
    expect(mocks.createNotificationSseInvalidationSource).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  }, 15_000);
});
