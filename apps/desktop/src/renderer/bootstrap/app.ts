import { createApp } from 'vue';
import { createPinia } from 'pinia';
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate';
import { createWebHashHistory } from 'vue-router';
import { APP_TITLE_NAME } from '@memoflow/assets';
import { createAppRouter } from '@memoflow/app-vue/router';
import {
  createI18nPlugin,
  loadLocaleMessages,
  translateMessageKey,
} from '@memoflow/app-vue/plugins/i18n';
import { readDesktopAccessSnapshot } from '@memoflow/app-vue/desktop';
import {
  createNotificationStartupHook,
  createNotificationClickNavigation,
} from '@memoflow/notification-ui';
import { applyAccent, applyThemeMode, usePresentationPreferenceStore } from '@memoflow/app-vue';
import { useAccountStore, useAuthenticationStore } from '@memoflow/account-ui';
import { progressStart, progressDone } from '@memoflow/ui-vue-shadcn/composables/useProgressBar';

import App from '../App.vue';
import { registerTrayNavigation } from '../platform/tray-navigation';
import { registerSystemNotice } from '../platform/system-notice';
import { installSettingUiHost } from '@memoflow/app-vue/di';
import { installDesktopAppServices } from '../platform/di-app';
// Residual 941: host bridge via getElectronBridge sole helper.
import { requireElectronBridge } from '../platform/electron-bridge';
import { initElectronFeatures } from '../platform/electron';
import {
  getDesktopServerStateRuntime,
  installDesktopServerStateRuntime,
  isDesktopServerStateDisposed,
  registerDesktopServerStateSource,
  registerDesktopServerStateStartupCancel,
} from '../platform/server-state';
import { shouldRedirectAuthenticatedDesktopEntry } from './route-entry';
import { pluginRoutes } from '../plugins/routes';
import { installPluginNavigation } from '../plugins/plugin-navigation';
import { createCloudAuthIpcClient } from '@memoflow/cloud-auth';
import { createResultIpcClient } from '@memoflow/ipc-client';
import { createAccountIpcClient } from '@memoflow/account-client';

/** Desktop-only wrapper: fills GoalDetailView's plugin-cards slot. */
const GoalDetailRoute = () => import('../routes/GoalDetailRoute.vue');

export async function bootstrapMainApp() {
  const app = createApp(App);

  const pinia = createPinia();
  pinia.use(piniaPluginPersistedstate);
  app.use(pinia);

  // The Settings host is provided before the first theme application: the
  // window-chrome sync reads `getDesktopAuthApi` from it (#1677 决策 2).
  const settingHost = installSettingUiHost(app, true);
  const presentationStore = usePresentationPreferenceStore();
  applyThemeMode(presentationStore.theme, settingHost);
  applyAccent(presentationStore.accent);
  // The store keeps the stored preference; i18n must receive the device-resolved
  // locale so the follow-system marker never reaches message loading.
  const resolvedLocale = presentationStore.resolvedLocale;
  document.documentElement.lang = resolvedLocale;

  const localeMessages = await loadLocaleMessages(resolvedLocale);
  app.use(createI18nPlugin(resolvedLocale, localeMessages));

  const bridge = requireElectronBridge('bootstrapMainApp');
  const desktopAccessSnapshot = await readDesktopAccessSnapshot(bridge);
  const authStore = useAuthenticationStore();
  const cloudSession = await createCloudAuthIpcClient(
    createResultIpcClient({ bridge }),
  ).getSession();
  if (cloudSession.ok) authStore.hydrateCloudSession(cloudSession.data);
  else authStore.reset();
  const accountStore = useAccountStore();
  const localAccount = await createAccountIpcClient(
    createResultIpcClient({ bridge }),
  ).getMyProfile();
  if (localAccount.ok) accountStore.setCurrentAccount(localAccount.data.account);
  else accountStore.reset();

  const router = createAppRouter({
    history: createWebHashHistory(),
    canAccessApp: () => desktopAccessSnapshot?.unlockState === 'UNLOCKED',
    additionalRoutes: pluginRoutes,
    // The management page is a standalone scene: a deep link must be visible
    // even when the business panel is closed, and it never becomes a tab.
    // Every Goal detail route name shares GoalDetailView; the wrapper adds the
    // desktop plugin-cards slot without touching goal-ui's route table.
    routeComponentOverrides: {
      'goal-detail': GoalDetailRoute,
      'goal-review-create': GoalDetailRoute,
      'goal-review-detail': GoalDetailRoute,
      'key-result-detail': GoalDetailRoute,
    },
  });

  router.beforeEach(() => {
    progressStart();
  });

  router.afterEach((to) => {
    progressDone();
    const titleKey = to.meta.title as string | undefined;
    const title = titleKey ? translateMessageKey(titleKey) : undefined;
    document.title = title ? `${title} - ${APP_TITLE_NAME}` : APP_TITLE_NAME;
  });

  // 已认证 renderer：mount 前创建/安装 server-state runtime（§3.1；desktop lane 走 PowerSync/IPC）。
  // auth-only entry（profile 锁定）不安装 Query Cache（plan §3.1 认证后安装；P2-4）。
  if (desktopAccessSnapshot?.unlockState === 'UNLOCKED') {
    installDesktopServerStateRuntime(app);
  }

  app.use(router);
  app.use(installDesktopAppServices, desktopAccessSnapshot);
  // Enabled plugin pages join the shell's business navigation; the source
  // refreshes after every navigation so lifecycle changes stay reflected.
  installPluginNavigation(app, router);
  initElectronFeatures(app);
  app.mount('#app');
  // Flush startup notices (queued before this renderer was ready) into the toast host.
  registerSystemNotice(bridge, translateMessageKey);
  registerDesktopServerStateSource({
    stop: registerTrayNavigation(
      bridge,
      router,
      () => desktopAccessSnapshot?.unlockState === 'UNLOCKED' && !isDesktopServerStateDisposed(),
    ),
  });

  const runStartupPhase = () => {
    if (isDesktopServerStateDisposed()) return;
    try {
      // 实时源只向 dispatcher 发 invalidation intent（Step 3）；Desktop 不启用 cloud SSE。
      const runtime = getDesktopServerStateRuntime();
      const identityScope = () => accountStore.getCurrentAccountId ?? '';
      if (runtime) {
        const notificationHook = createNotificationStartupHook({
          dispatcher: runtime.dispatcher,
          identityScope,
        });
        notificationHook.start();
        registerDesktopServerStateSource(notificationHook);
      }
      // R3 收尾：桌面通知点击 → 稳定导航（navigationIntent / category landing）。
      createNotificationClickNavigation(router, () => bridge).start();
    } catch (error) {
      console.error('[desktop] APP_STARTUP phase failed', error);
    }
  };

  // Deferred startup is lifecycle-guarded and cancellable: a logout/profile lock that runs
  // before it fires must not start realtime sources after cleanup (plan §3.1 ordering; P2-3).
  // 延迟启动带生命周期守卫且可取消：若登出/锁屏先于其执行，不得在清理后启动实时源（P2-3）。
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const handle = window.requestIdleCallback(runStartupPhase, { timeout: 3000 });
    registerDesktopServerStateStartupCancel(() => window.cancelIdleCallback(handle));
  } else {
    const handle = globalThis.setTimeout(runStartupPhase, 0);
    registerDesktopServerStateStartupCancel(() => globalThis.clearTimeout(handle));
  }

  void router.isReady().then(() => {
    if (desktopAccessSnapshot?.unlockState !== 'UNLOCKED') {
      return;
    }

    if (!shouldRedirectAuthenticatedDesktopEntry(router.currentRoute.value.name)) {
      return;
    }

    void router.replace('/');
  });
}
