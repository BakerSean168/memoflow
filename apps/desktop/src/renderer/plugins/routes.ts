import type { RouteRecordRaw } from 'vue-router';

/**
 * Desktop-only plugin surfaces.
 *
 * `/plugins` is the host-owned management page: it lists installations and
 * edits grants, and never renders plugin markup. `/plugins/:pluginId` is the
 * thin sandbox shell for the verified package's own UI. The static segment is
 * listed first so it can never be shadowed by the parameterized route.
 */
export const pluginRoutes: RouteRecordRaw[] = [
  {
    path: 'plugins',
    name: 'plugin-management',
    component: () => import('./PluginManagementView.vue'),
    meta: { requiresAuth: true, title: 'pluginManagement.title' },
  },
  {
    path: 'plugins/:pluginId',
    name: 'plugin-host',
    component: () => import('./PluginHostView.vue'),
    meta: { requiresAuth: true },
  },
];
