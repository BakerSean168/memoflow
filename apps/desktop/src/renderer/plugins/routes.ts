import type { RouteRecordRaw } from 'vue-router';

/**
 * Desktop-only plugin surfaces. The route is a thin host shell: the verified
 * package's own UI renders inside the sandboxed iframe, never in the host DOM.
 */
export const pluginRoutes: RouteRecordRaw[] = [
  {
    path: 'plugins/:pluginId',
    name: 'plugin-host',
    component: () => import('./PluginHostView.vue'),
    meta: { requiresAuth: true },
  },
];
