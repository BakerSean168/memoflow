import { createMemoryHistory } from 'vue-router';
import { describe, expect, it } from 'vitest';
import { createAppRouter } from './index';
import MobileSettingsPage from '../layouts/shell/MobileSettingsPage.vue';

describe('createAppRouter', () => {
  it('mounts the AI Agent Workspace at the root route', () => {
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });

    const route = router.resolve('/');

    expect(route.name).toBe('ai-workspace');
    expect(route.meta.title).toBe('aiAssistant.chatPage.title');
  });

  it('opens the browser connection dialog for wide Web deep links', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
      browserT3: true,
    });
    await router.push('/ai/chat');
    expect(router.currentRoute.value.fullPath).toBe('/?ai=connect');
  });

  it('redirects the legacy /ai/chat entry to the AI workspace root', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });

    await router.push('/ai/chat');

    expect(router.currentRoute.value.name).toBe('ai-workspace');
    expect(router.currentRoute.value.path).toBe('/');
    expect(router.currentRoute.value.query.section).toBeUndefined();
  });

  it('keeps the AI intent when the narrow shell redirects the legacy /ai/chat entry', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });

    await router.push('/ai/chat');

    expect(router.currentRoute.value.name).toBe('ai-workspace');
    expect(router.currentRoute.value.path).toBe('/');
    expect(router.currentRoute.value.query.section).toBe('ai');
  });

  it('keeps the AI intent at the 767px narrow edge and drops it from 768px upward', async () => {
    // 窄屏判定与壳一致：<768 CSS px 才把 AI 意图带进 `/?section=ai`。
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 767 });
    const narrow = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });
    await narrow.push('/ai/chat');
    expect(narrow.currentRoute.value.path).toBe('/');
    expect(narrow.currentRoute.value.query.section).toBe('ai');

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 768 });
    const wide = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });
    await wide.push('/ai/chat');
    expect(wide.currentRoute.value.path).toBe('/');
    expect(wide.currentRoute.value.query.section).toBeUndefined();
  });

  it('defaults the /auth route to the platform AuthApp entry (not in-shell guest AuthView)', async () => {
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => false,
    });

    const route = router.getRoutes().find((item) => item.path === '/auth');
    expect(route).toBeTruthy();
    // Lazy component resolves to AuthPlatformEntry for web main shell.
    const loader = route?.components?.default as
      | (() => Promise<{ default: { name?: string; __name?: string } }>)
      | undefined;
    expect(typeof loader).toBe('function');
    const mod = await loader!();
    const name = mod.default.name ?? mod.default.__name ?? '';
    expect(name).toMatch(/AuthPlatformEntry/i);
  });

  it('keeps the existing login entry reachable without a session and carries the AI intent back', async () => {
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => false,
    });

    const auth = router.resolve('/auth?redirect=/?section=ai');
    // The login entry is not auth-gated, so the narrow AI guide can always hand
    // the user over to the existing flow (no second login, no address input).
    expect(auth.matched.at(-1)?.meta.requiresAuth).toBe(false);

    await router.push('/auth?redirect=/?section=ai');
    expect(router.currentRoute.value.path).toBe('/auth');
    expect(router.currentRoute.value.query.redirect).toBe('/?section=ai');
  });

  it('renders the mobile settings page at /settings', () => {
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });
    const settings = router.resolve('/settings');
    // `/settings` stays the same named route and URL; narrow devices just render
    // the shared settings view directly instead of the desktop dialog deep-link.
    expect(settings.name).toBe('settings');
    expect(settings.matched.at(-1)?.components?.default).toBe(MobileSettingsPage);
    expect(router.resolve('/settings?tab=updates').query.tab).toBe('updates');
  });

  it('redirects the legacy /account entry into the settings account tab on every width', async () => {
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });
    await router.push('/account');
    expect(router.currentRoute.value.path).toBe('/settings');
    expect(router.currentRoute.value.query.tab).toBe('account');
  });

  it('replaces a named module route component only when a host passes overrides', () => {
    const Marker = { name: 'GoalDetailRouteMarker', template: '<div />' };
    const router = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
      routeComponentOverrides: { 'goal-detail': Marker },
    });

    const overridden = router.resolve('/goals/goal-1');
    expect(overridden.name).toBe('goal-detail');
    expect(overridden.matched.at(-1)?.components?.default).toBe(Marker);

    const untouched = createAppRouter({
      history: createMemoryHistory(),
      canAccessApp: () => true,
    });
    expect(untouched.resolve('/goals/goal-1').matched.at(-1)?.components?.default).not.toBe(Marker);
  });
});
