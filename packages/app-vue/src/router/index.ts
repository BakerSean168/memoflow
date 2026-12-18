import {
  createRouter,
  createWebHistory,
  type RouteRecordRaw,
  type RouterHistory,
} from 'vue-router';
import type { Component } from 'vue';
import { createAppAccessGuard } from './guards';
import { createSettingsSceneGuard } from '../layouts/shell/surface-leave-protocol';
// The Schedule surfaces consume a host port bound by this composition root.
import { installScheduleUiHost } from '../di/schedule-ui-host';

installScheduleUiHost();

import ShellHost from '../layouts/shell/ShellHost.vue';
import ShellHomeRoute from '../layouts/shell/shell-home-route';
import MobileSettingsPage from '../layouts/shell/MobileSettingsPage.vue';
import { isMobileShellWindow, mobileSectionLocation } from '../layouts/shell/shell-fork';
import { isStandaloneSettingsPath } from '../layouts/shell/shell-scene';

// Module routes
import { accountRoutes } from '@memoflow/account-ui';
import { goalRoutes } from '@memoflow/goal-ui';
import { taskRoutes } from '@memoflow/task-ui';
import { routineRoutes } from '@memoflow/routine-ui';
import { scheduleRoutes } from '@memoflow/schedule-ui';
import { repositoryRoutes } from '@memoflow/repository-ui';
import { notificationRoutes } from '@memoflow/notification-ui';
import { settingRoutes } from '@memoflow/setting-ui';
import { aiRoutes } from '@memoflow/ai-ui/router';

/** Nested-route clone that swaps the component of every named match. */
function withComponentOverrides(
  routes: RouteRecordRaw[],
  overrides: Readonly<Record<string, Component>>,
): RouteRecordRaw[] {
  return routes.map((route) => {
    const next = { ...route } as RouteRecordRaw;
    const override = typeof route.name === 'string' ? overrides[route.name] : undefined;
    if (override) (next as { component?: Component }).component = override;
    if ('children' in route && route.children) {
      (next as { children?: RouteRecordRaw[] }).children = withComponentOverrides(
        route.children,
        overrides,
      );
    }
    return next;
  });
}

/**
 * `/ai/chat` redirects to the root workspace. The narrow shell keeps its three
 * first-level pages in the root URL, so the redirect has to carry the AI intent
 * (`/?section=ai`) there. Wide viewports keep the historical redirect to `/`.
 */
function withNarrowAiIntent(routes: RouteRecordRaw[]): RouteRecordRaw[] {
  return routes.map((route): RouteRecordRaw => {
    if (route.name !== 'ai-chat') return route;
    return {
      path: route.path,
      name: route.name,
      redirect: () => (isMobileShellWindow() ? mobileSectionLocation('ai') : '/'),
    };
  });
}

/**
 * 窄屏设置/账户深链：桌面 `/settings`、`/account` 是壳层设置弹窗的深链，AppShell
 * 保持工作区常驻并从路由打开弹窗。窄屏没有桌面壳，`/settings`（含 `/account`
 * 重定向到它的设置 tab 地址）直接由移动设置页渲染既有 UserSettingsView；
 * 宽屏与 Electron 的组件不变（保持字节级一致）。
 */
function withMobileSettingsRoute(routes: RouteRecordRaw[]): RouteRecordRaw[] {
  return routes.map((route): RouteRecordRaw => {
    if (route.name !== 'settings') return route;
    const next = { ...route } as RouteRecordRaw & { component?: Component };
    if (isStandaloneSettingsPath(route.path)) next.component = MobileSettingsPage;
    return next;
  });
}

export function createAppRouter(options?: {
  history?: RouterHistory;
  canAccessApp?: () => boolean;
  loginRoute?: string;
  authView?: RouteRecordRaw['component'];
  additionalRoutes?: RouteRecordRaw[];
  additionalTopLevelRoutes?: RouteRecordRaw[];
  /**
   * Replaces a shared module route's component by name. Desktop wraps the Goal
   * detail view to fill a slot only it can provision; Web passes none, so its
   * route records stay byte-for-byte the same.
   */
  routeComponentOverrides?: Readonly<Record<string, Component>>;
}) {
  const {
    history = createWebHistory(),
    canAccessApp,
    loginRoute,
    authView,
    additionalRoutes = [],
    additionalTopLevelRoutes = [],
    routeComponentOverrides,
  } = options ?? {};

  const routes: RouteRecordRaw[] = [
    ...additionalTopLevelRoutes,
    {
      path: '/auth',
      name: 'auth',
      component: authView ?? (() => import('../views/AuthPlatformEntry.vue')),
      meta: { requiresAuth: false, layout: 'auth' },
    },
    {
      path: '/',
      component: ShellHost,
      meta: { requiresAuth: true },
      children: [
        {
          // STATE A（纯 AI 态）：AI 工作区是壳常驻层，此路由不渲染内容（V2 §2.1）。
          path: '',
          name: 'ai-workspace',
          component: ShellHomeRoute,
          meta: { title: 'aiAssistant.chatPage.title' },
        },
        // Module routes
        ...accountRoutes,
        ...goalRoutes,
        ...taskRoutes,
        ...routineRoutes,
        ...scheduleRoutes,
        ...repositoryRoutes,
        ...notificationRoutes,
        ...withNarrowAiIntent(aiRoutes),
        ...withMobileSettingsRoute(settingRoutes),
        // Host-provided additional routes
        ...additionalRoutes,
      ],
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('../views/NotFoundView.vue'),
    },
  ];

  const router = createRouter({
    history,
    routes: routeComponentOverrides
      ? withComponentOverrides(routes, routeComponentOverrides)
      : routes,
  });

  router.beforeEach(createAppAccessGuard({ canAccessApp, accessEntryRoute: loginRoute }));
  // Preserve old GitHub callback/deep links after moving connection UI out of Settings.
  router.beforeEach((to) => {
    if (to.path !== '/settings' || to.query.tab !== 'repository') return;
    const query = { ...to.query };
    delete query.tab;
    return { path: '/repository', query, replace: true };
  });
  router.beforeEach(createSettingsSceneGuard());

  return router;
}

export * from './guards';
