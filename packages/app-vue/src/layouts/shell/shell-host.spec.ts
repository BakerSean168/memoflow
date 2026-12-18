/** @vitest-environment happy-dom */
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import ShellHost from './ShellHost.vue';
import {
  MOBILE_SECTION_QUERY_KEY,
  resolveMobileSection,
  withoutMobileSectionQuery,
} from './shell-fork';
import { MODULE_TITLE_KEYS, useAppShellStore } from './useAppShellStore';

const hostState = vi.hoisted(() => ({ desktop: false }));

vi.mock('../../shared/utils/desktop-auth-recovery', () => ({
  hasDesktopAuthApi: () => hostState.desktop,
}));

// The fork decision is what this spec owns; the desktop shell has its own spec.
vi.mock('./AppShell.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue');
  return {
    default: define({
      name: 'AppShell',
      render: () => render('div', { 'data-testid': 'desktop-shell-probe' }),
    }),
  };
});

installShellTestCleanup();

const RootProbe = defineComponent({
  name: 'RootProbe',
  render: () => h('div', { 'data-testid': 'root-route-probe' }),
});
const GoalProbe = defineComponent({
  name: 'GoalProbe',
  render: () => h('div', { 'data-testid': 'goal-route-probe' }),
});

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

async function mountHost(initialPath = '/', seed?: () => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  seed?.();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: RootProbe },
      { path: '/goals', component: GoalProbe },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(ShellHost, { global: { plugins: [pinia, router] } });
  await flushPromises();
  return { wrapper, router, store: useAppShellStore() };
}

beforeEach(() => {
  hostState.desktop = false;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
});

describe('ShellHost narrow-screen fork', () => {
  it.each([
    [767, 'mobile'],
    [768, 'desktop'],
    [800, 'desktop'],
    [1024, 'desktop'],
    [1280, 'desktop'],
  ])('selects %ipx web viewport → %s shell', async (width, expected) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(expected === 'mobile');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(
      expected === 'desktop',
    );
  });

  it('keeps the desktop shell at every width in Electron', async () => {
    hostState.desktop = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);
  });

  it('never mounts desktop controls or restores persisted tabs on the mobile shell', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    const { wrapper, router, store } = await mountHost('/', () => {
      const seeded = useAppShellStore();
      seeded.openTab({
        module: 'goal',
        route: '/goals',
        title: 'Goals',
        titleKey: MODULE_TITLE_KEYS.goal,
        intent: 'deeplink',
      });
    });
    // The URL keeps the business deep link instead of being rewritten to the tab.
    await router.push('/goals');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(store.tabs).toHaveLength(1);
    expect(store.activeTab?.route).toBe('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);
  });

  it('derives the selected section from the committed URL', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const me = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(me.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'me',
    );
    const ai = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(ai.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'ai',
    );
    const home = await mountHost('/');
    expect(home.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
  });

  it('keeps the business URL when the viewport narrows into the mobile shell', async () => {
    const { wrapper, router } = await mountHost('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.fullPath).toBe('/goals');
  });

  it('strips the mobile section query when the viewport widens back to desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBe('ai');

    setViewport(1280);
    await nextTick();
    await flushPromises();

    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(router.currentRoute.value.path).toBe('/');
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBeUndefined();
  });

  it('defers the shell swap while an edit is still dirty', async () => {
    const { wrapper, store } = await mountHost('/goals');
    store.setSurfaceStatus('dirty');
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);

    store.setSurfaceStatus('clean');
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
  });
});

describe('shell fork route mapping', () => {
  it('maps the root and module deep links to sections', () => {
    expect(resolveMobileSection('/', {})).toBe('business');
    expect(resolveMobileSection('/', { section: 'me' })).toBe('me');
    expect(resolveMobileSection('/', { section: 'ai' })).toBe('ai');
    expect(resolveMobileSection('/', { section: ['ai'] })).toBe('ai');
    expect(resolveMobileSection('/', { section: 'unknown' })).toBe('business');
    expect(resolveMobileSection('/goals', { section: 'ai' })).toBe('business');
  });

  it('drops only the mobile section query and leaves ordinary links untouched', () => {
    expect(withoutMobileSectionQuery({ tab: 'general' })).toBeNull();
    expect(withoutMobileSectionQuery({ section: 'ai' })).toEqual({});
    expect(withoutMobileSectionQuery({ tab: 'general', section: 'me' })).toEqual({
      tab: 'general',
    });
  });
});
