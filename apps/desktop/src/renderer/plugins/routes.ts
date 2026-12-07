import type { RouteRecordRaw } from 'vue-router';

/**
 * Desktop-only plugin surfaces.
 *
 * `/plugins` is the host-owned management page: it lists installations and
 * edits grants, and never renders plugin markup. It stays a top-level scene
 * (outside the business-tab shell) so a deep link always renders it, even when
 * the business panel is closed; it is registered before the shell so the static
 * segment can never be shadowed by the parameterized route.
 *
 * `/plugins/:pluginId` is the thin sandbox shell for the verified package's own
 * UI and remains a normal shell child route. A second segment carries the
 * plugin-authored page path so a declared page route (and a deep link to it)
 * resolves to the same host view; the shell opens the business panel for it
 * without creating a business tab (`meta.shellSurface`).
 */
export const pluginManagementRoutes: RouteRecordRaw[] = [
  {
    path: '/plugins',
    name: 'plugin-management',
    component: () => import('./PluginManagementView.vue'),
    meta: { requiresAuth: true, title: 'pluginManagement.title' },
  },
];

export const pluginRoutes: RouteRecordRaw[] = [
  {
    path: 'plugins/:pluginId/:pageMatch(.*)*',
    name: 'plugin-host',
    component: () => import('./PluginHostView.vue'),
    meta: { requiresAuth: true, shellSurface: 'business' },
  },
];
