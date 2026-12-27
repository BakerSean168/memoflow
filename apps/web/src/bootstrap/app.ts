import { createApp } from 'vue';
import { createPinia } from 'pinia';
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate';
import { createWebHistory } from 'vue-router';
import { APP_TITLE_NAME } from '@memoflow/assets';
import {
  createAppRouter,
  useAuthenticationStore,
  applyAccent,
  applyThemeMode,
  presentWebLiveNotification,
  usePresentationPreferenceStore,
} from '@memoflow/app-vue/web-bootstrap';
import {
  createNotificationStartupHook,
  createNotificationSseInvalidationSource,
} from '@memoflow/app-vue';
import {
  createI18nPlugin,
  loadLocaleMessages,
  translateMessageKey,
} from '@memoflow/app-vue/web-i18n';
import { progressStart, progressDone } from '@memoflow/ui-vue-shadcn/composables/useProgressBar';

import App from '../App.vue';
import { installSettingUiHost } from '@memoflow/app-vue/di';
import {
  executeWebNotificationAction,
  getMobileGuestMergeController,
  installAppServices,
  bindMobileSessionInvalidation,
} from '../platform/di-app';
import {
  getWebServerStateRuntime,
  installWebServerStateRuntime,
  isWebServerStateDisposed,
  registerWebServerStateSource,
  registerWebServerStateStartupCancel,
} from '../platform/server-state';
import { createCloudAuthHttpClient } from '@memoflow/cloud-auth';
import { getWebRuntime, initWebRuntime, isGuestRuntime } from '../platform/mobile/runtime';
import {
  isValidGuestProfile,
  loadOrCreateGuestProfile,
  type GuestProfile,
} from '../platform/mobile/guest-profile';
import { createAuthorizedEventSource } from '../platform/mobile/fetch-event-source';
import { resolveStartupSession } from '../platform/mobile/startup-session';
import { initMobileTaskOffline } from '../platform/mobile/offline/runtime';

function showGuestRuntimeFailure(): void {
  if (typeof document === 'undefined') return;
  const container = document.getElementById('app');
  if (!container) return;
  const alert = document.createElement('div');
  alert.setAttribute('role', 'alert');
  alert.setAttribute('data-testid', 'guest-runtime-error');
  alert.className =
    'flex min-h-screen items-center justify-center bg-neutral-950 px-6 text-center text-sm text-red-200';
  alert.textContent = '本机数据初始化失败，请重启应用后重试。';
  container.replaceChildren(alert);
}

export async function bootstrapMainApp() {
  const bootStartedAt = performance.now();
  // Resolve the runtime before any client is built: a bundled Capacitor shell
  // points at its discovered server with a Bearer token, a browser tab keeps
  // the same-origin cookie lane.
  await initWebRuntime();
  const runtimeInitMs = Math.round((performance.now() - bootStartedAt) * 100) / 100;
  const webRuntime = getWebRuntime();
  const guestMode = isGuestRuntime(webRuntime);

  const app = createApp(App);

  const pinia = createPinia();
  pinia.use(piniaPluginPersistedstate);
  app.use(pinia);

  const authStore = useAuthenticationStore();
  authStore.setIsInitializing(true);
  let guestProfile: GuestProfile | null = null;
  let authSessionMs = 0;
  if (guestMode) {
    // Local guest mode: create/load the device guest identity and never contact
    // the account server or read cloud credentials.
    guestProfile = loadOrCreateGuestProfile();
    authStore.reset();
    installWebServerStateRuntime(app, {
      identityScope: () => guestProfile?.identityId ?? '',
    });
  } else {
    const authClient = createCloudAuthHttpClient({
      baseUrl: webRuntime.authBaseUrl,
      baseUrlProvider: () => getWebRuntime().authBaseUrl,
      tokenProvider: getWebRuntime().tokenProvider,
      credentials: webRuntime.withCredentials ? 'include' : 'omit',
    });
    const cloudSession = await resolveStartupSession(webRuntime, authClient);
    authSessionMs = Math.round((performance.now() - bootStartedAt) * 100) / 100;
    if (cloudSession?.account && cloudSession.session) {
      authStore.hydrateCloudSession(cloudSession);
      // 认证完成并取得 identity 后创建/安装 server-state runtime（§3.1：每个 renderer 恰好一个）。
      installWebServerStateRuntime(app);
    } else {
      authStore.reset();
      window.location.replace('/auth');
      return;
    }
  }
  const currentIdentityScope = () => guestProfile?.identityId ?? authStore.getIdentityId ?? '';

  // The Settings host is provided before the first theme application: the
  // renderer chrome sync reads `getDesktopAuthApi` from it (#1677 决策 2).
  const settingHost = installSettingUiHost(app);
  const presentationStore = usePresentationPreferenceStore();
  applyThemeMode(presentationStore.theme, settingHost);
  applyAccent(presentationStore.accent);
  // The store keeps the stored preference; i18n must receive the device-resolved
  // locale so the follow-system marker never reaches message loading.
  const resolvedLocale = presentationStore.resolvedLocale;
  document.documentElement.lang = resolvedLocale;

  const localeMessages = await loadLocaleMessages(resolvedLocale);
  app.use(createI18nPlugin(resolvedLocale, localeMessages));

  const router = createAppRouter({
    browserT3: webRuntime.mode === 'web',
    history: createWebHistory(),
    canAccessApp: () =>
      authStore.isAuthenticated ||
      (guestMode && guestProfile !== null && isValidGuestProfile(guestProfile)),
  });
  router.beforeEach(() => progressStart());
  router.afterEach((to) => {
    progressDone();
    const titleKey = to.meta.title as string | undefined;
    const title = titleKey ? translateMessageKey(titleKey) : undefined;
    document.title = title ? `${title} - ${APP_TITLE_NAME}` : APP_TITLE_NAME;
  });
  app.use(router);

  // The delivery worker captures the native host and approval registry when it starts.
  app.use(installAppServices);

  // Bundled Capacitor shell (#1688 M1-B): compose the Task offline runtime on
  // the local SQLite database before the UI injects TASK_SERVICE_KEY. A boot
  // failure in guest mode shows an explicit fault with no HTTP fallback.
  if (webRuntime.mode === 'bundled' && guestMode && guestProfile) {
    try {
      const offline = await initMobileTaskOffline({
        runtime: webRuntime,
        localRemindersEnabled: true,
        profile: guestProfile.profile,
        getIdentityId: () => guestProfile?.identityId ?? '',
        bootStartedAt,
      });
      if (!offline) throw new Error('Guest local runtime unavailable');
      if (typeof window !== 'undefined') {
        window.__memoflowMobileStartupTiming = {
          ...offline.startupTiming,
          runtimeInitMs,
          authSessionMs,
        };
      }
    } catch (error) {
      console.error('[mobile-task-offline] guest local runtime failed', error);
      showGuestRuntimeFailure();
      return;
    }
  } else if (webRuntime.mode === 'bundled') {
    try {
      const offline = await initMobileTaskOffline({
        runtime: webRuntime,
        localRemindersEnabled: true,
        profile: webRuntime.profile,
        getIdentityId: () => authStore.getIdentityId ?? '',
        bootStartedAt,
      });
      if (offline && typeof window !== 'undefined') {
        window.__memoflowMobileStartupTiming = {
          ...offline.startupTiming,
          runtimeInitMs,
          authSessionMs,
        };
      }
    } catch (error) {
      console.warn('[mobile-task-offline] boot failed; falling back to HTTP Task client', error);
    }
  }

  if (webRuntime.mode === 'bundled') bindMobileSessionInvalidation();
  app.mount('#app');
  // #1689 / #1690 E2-b: after the authenticated mobile shell mounts, check once
  // whether a prior guest login origin has real local data to offer merging.
  if (webRuntime.mode === 'bundled' && !guestMode && authStore.isAuthenticated) {
    void getMobileGuestMergeController?.()
      ?.checkAfterMount()
      .catch((error) => console.warn('[mobile-guest-merge] post-mount check failed', error));
  }
  if (webRuntime.mode === 'bundled' && typeof window !== 'undefined') {
    const timing = window.__memoflowMobileStartupTiming;
    if (timing) {
      window.__memoflowMobileStartupTiming = {
        ...timing,
        appReadyMs: Math.round((performance.now() - bootStartedAt) * 100) / 100,
      };
      console.info('[mobile-startup] segments', window.__memoflowMobileStartupTiming);
    }
  }

  // Startup hooks — explicit composition, no global phase registry
  // 实时源只向 dispatcher 发 invalidation intent（Step 3）；Web 额外启用 SSE 源，Desktop 不启用。
  const runStartupPhase = () => {
    if (isWebServerStateDisposed()) return;
    const runtime = getWebServerStateRuntime();
    if (!runtime) return;
    const identityScope = currentIdentityScope;
    const notificationHook = createNotificationStartupHook({
      dispatcher: runtime.dispatcher,
      identityScope,
    });
    notificationHook.start();
    registerWebServerStateSource(notificationHook);

    // Guest mode never starts the cloud SSE stream or account requests.
    if (guestMode) return;

    // Cursor is scoped by identity so account B never inherits account A's cursor (P2-5).
    // cursor 按 identity 隔离，账户 B 不会继承账户 A 的游标（P2-5）。
    const sseCursorKey = `memoflow:notifications:sse-cursor:${identityScope()}`;
    // Bundled shells reach a different origin than the WebView, so the SSE URL
    // is absolute and the stream carries the Bearer token via fetch (never a URL
    // token); browser tabs keep the same-origin EventSource.
    const sseOrigin =
      webRuntime.mode === 'bundled' ? webRuntime.authBaseUrl : window.location.origin;
    const sseSource = createNotificationSseInvalidationSource({
      dispatcher: runtime.dispatcher,
      identityScope,
      url: `${sseOrigin}/api/v1/notifications/sse`,
      ...(webRuntime.mode === 'bundled'
        ? { eventSource: createAuthorizedEventSource(webRuntime) }
        : {}),
      presentInAppDispatch: (event) => {
        presentWebLiveNotification(event, {
          executeAction: executeWebNotificationAction,
          onActionSettled: (request) => {
            void runtime.dispatcher.invalidate({
              target: 'notification',
              identityScope: identityScope(),
              source: 'mutation',
              entityId: request.notificationId,
            });
          },
          translate: translateMessageKey,
        });
      },
      cursorStore: {
        get: () => {
          try {
            return localStorage.getItem(sseCursorKey) ?? undefined;
          } catch {
            return undefined;
          }
        },
        set: (cursor) => {
          try {
            localStorage.setItem(sseCursorKey, cursor);
          } catch {
            // Best-effort cursor persistence.
          }
        },
      },
    });
    sseSource.start();
    registerWebServerStateSource(sseSource);
  };

  // Deferred startup is lifecycle-guarded and cancellable: a logout that runs before it
  // fires must not start realtime sources after cleanup (plan §3.1 ordering; P2-5).
  // 延迟启动带生命周期守卫且可取消：若登出先于其执行，不得在清理后启动实时源（P2-5）。
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const handle = window.requestIdleCallback(runStartupPhase, { timeout: 3000 });
    registerWebServerStateStartupCancel(() => window.cancelIdleCallback(handle));
  } else {
    const handle = globalThis.setTimeout(runStartupPhase, 0);
    registerWebServerStateStartupCancel(() => globalThis.clearTimeout(handle));
  }
}
