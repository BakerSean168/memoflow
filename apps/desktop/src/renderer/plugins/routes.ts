import type { RouteRecordRaw } from 'vue-router';

export const pluginRoutes: RouteRecordRaw[] = [
  {
    path: 'plugins/:pluginId/:pageMatch(.*)*',
    name: 'plugin-host',
    component: () => import('./PluginHostView.vue'),
    meta: { requiresAuth: true, shellSurface: 'business', shellPluginTab: true },
  },
];
