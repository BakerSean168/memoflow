/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import ShellHost from './ShellHost.vue';
import {
  MOBILE_SECTION_QUERY_KEY,
  MOBILE_SHELL_SECTIONS,
  isMobileKeyboardOpen,
  isTextEntryElement,
  resolveMobileSection,
  withoutMobileSectionQuery,
} from './shell-fork';
import { MODULE_TITLE_KEYS, useAppShellStore } from './useAppShellStore';

const hostState = vi.hoisted(() => ({ desktop: false }));
const confirmState = vi.hoisted(() => ({
  calls: [] as unknown[],
  answer: false,
  call(options: unknown): Promise<boolean> {
    confirmState.calls.push(options);
    return Promise.resolve(confirmState.answer);
  },
}));

vi.mock('../../shared/utils/desktop-auth-recovery', () => ({
  hasDesktopAuthApi: () => hostState.desktop,
}));

// The leave protocol asks for confirmation through the shared `useConfirm`
// singleton; the refusal test drives that answer directly.
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: unknown) => confirmState.call(options),
  };
});

vi.mock('vue-sonner', () => ({
  toast: { info: vi.fn() },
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

/**
 * A text-entry probe inside the business route: the keyboard-collapse test
 * focuses its input and shrinks the visual viewport, mirroring a soft keyboard
 * with `adjustResize`.
 */
const TextEntryProbe = defineComponent({
  name: 'TextEntryProbe',
  render: () =>
    h('div', [
      h('div', { 'data-testid': 'root-route-probe' }),
      h('input', { 'data-testid': 'text-entry-probe', type: 'text' }),
    ]),
});

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function installVisualViewport(initial: { height: number; offsetTop?: number }): {
  set: (height: number, offsetTop?: number) => void;
  restore: () => void;
} {
  const target = new EventTarget();
  const state = { height: initial.height, offsetTop: initial.offsetTop ?? 0 };
  const viewport = {
    get height() {
      return state.height;
    },
    get offsetTop() {
      return state.offsetTop;
    },
    width: 360,
    scale: 1,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  const descriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  return {
    set(height: number, offsetTop = 0) {
      state.height = height;
      state.offsetTop = offsetTop;
      target.dispatchEvent(new Event('resize'));
    },
    restore() {
      if (descriptor) Object.defineProperty(window, 'visualViewport', descriptor);
      else Reflect.deleteProperty(window, 'visualViewport');
    },
  };
}

async function mountHost(initialPath = '/', seed?: () => void, options?: { attachTo?: Element }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  seed?.();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: TextEntryProbe },
      { path: '/goals', component: GoalProbe },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(ShellHost, {
    attachTo: options?.attachTo,
    global: { plugins: [pinia, router] },
  });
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

    // Regression lock: no desktop chrome may leak into the mobile shell.
    for (const testId of [
      'window-header',
      'window-header-drag-surface',
      'shell-primary-capsules',
      'shell-utility-capsules',
      'shell-right-panel-toggle',
      'shell-account-card',
      'business-panel',
      'business-panel-focus-toggle',
    ]) {
      expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(false);
    }
    expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(true);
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

/** Wait for the shell's rAF-throttled keyboard sync to run. */
async function settleKeyboard(): Promise<void> {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await nextTick();
  await flushPromises();
}

describe('MobileShell slice 2 — three-entry bottom bar', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('renders the fixed 我 / AI 对话 / 业务 order, equal thirds, with the selected tab marked', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    const nav = wrapper.get('[data-testid="mobile-bottom-nav"]');
    expect(nav.classes()).toContain('grid');
    expect(nav.classes()).toContain('grid-cols-3');
    // 56px bar; the bottom safe-area inset is added to this element exactly once.
    expect(nav.classes()).toContain('shrink-0');
    expect(nav.classes()).toContain('bg-background');
    // happy-dom drops `env()` declarations from inline styles, so the safe-area
    // contract is asserted on the component source itself.
    const shellSource = readFileSync(resolve(__dirname, '../shell/MobileShell.vue'), 'utf8');
    expect(shellSource.match(/env\(safe-area-inset-top/g)).toHaveLength(1);
    expect(shellSource.match(/env\(safe-area-inset-bottom/g)).toHaveLength(1);
    expect(shellSource).toContain("paddingTop: 'env(safe-area-inset-top, 0px)'");
    expect(shellSource).toContain("paddingBottom: 'env(safe-area-inset-bottom, 0px)'");
    expect(shellSource).not.toContain('env(safe-area-inset-left');
    expect(shellSource).not.toContain('env(safe-area-inset-right');

    const tabs = nav.findAll('button');
    expect(tabs).toHaveLength(3);
    expect(MOBILE_SHELL_SECTIONS).toEqual(['me', 'ai', 'business']);
    expect(tabs.map((tab) => tab.attributes('data-testid'))).toEqual([
      'mobile-tab-me',
      'mobile-tab-ai',
      'mobile-tab-business',
    ]);
    for (const tab of tabs) {
      // 120×56 cell at 360px, 22px icon above a 12px label.
      expect(tab.classes()).toContain('h-14');
      expect(tab.classes()).toContain('min-w-0');
      expect(tab.classes()).toContain('text-xs');
      expect(tab.classes()).toContain('flex-col');
      expect(tab.find('svg').classes()).toContain('h-[22px]');
      expect(tab.find('svg').classes()).toContain('w-[22px]');
    }

    // Only the committed section carries aria-current and the active styling.
    expect(tabs[0]?.attributes('aria-current')).toBe('page');
    expect(tabs[0]?.attributes('data-mobile-tab-active')).toBe('true');
    expect(tabs[0]?.classes()).toContain('bg-accent');
    expect(tabs[0]?.classes()).toContain('font-semibold');
    expect(tabs[0]?.classes()).toContain('text-primary');
    expect(tabs[1]?.attributes('aria-current')).toBeUndefined();
    expect(tabs[2]?.attributes('aria-current')).toBeUndefined();
  });

  it('follows the committed URL for every section and falls back to business on module deep links', async () => {
    const { wrapper, router } = await mountHost('/');
    const selectedTestId = (): string | undefined =>
      wrapper
        .findAll('[data-testid^="mobile-tab-"]')
        .find((tab) => tab.attributes('aria-current') === 'page')
        ?.attributes('data-testid');

    expect(selectedTestId()).toBe('mobile-tab-business');

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    await flushPromises();
    expect(selectedTestId()).toBe('mobile-tab-ai');
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'ai',
    );

    await router.push('/goals');
    await flushPromises();
    expect(selectedTestId()).toBe('mobile-tab-business');
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);
  });

  it('replaces history on a first-level switch so repeated taps never stack entries', async () => {
    const { wrapper, router } = await mountHost('/');
    const meTab = wrapper.get('[data-testid="mobile-tab-me"]');
    const aiTab = wrapper.get('[data-testid="mobile-tab-ai"]');
    const businessTab = wrapper.get('[data-testid="mobile-tab-business"]');

    await meTab.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'me',
    );

    await aiTab.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    await meTab.trigger('click');
    await aiTab.trigger('click');
    await businessTab.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/');

    // Re-tapping the selected root is a no-op and never adds a history entry.
    const before = router.currentRoute.value.fullPath;
    await businessTab.trigger('click');
    await businessTab.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe(before);
  });

  it('keeps one mounted page at a time — the previous route is swapped, not cached', async () => {
    const { wrapper, router } = await mountHost('/');
    expect(wrapper.find('[data-testid="text-entry-probe"]').exists()).toBe(true);

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    await flushPromises();
    // Same root route, different section: the placeholder page is still the
    // single mounted content view, and no KeepAlive copies exist in the shell.
    expect(wrapper.findAll('[data-testid="mobile-shell-content"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="root-route-probe"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(false);
  });

  it('does not change URL, selection or the in-progress edit when the leave check refuses', async () => {
    confirmState.calls.length = 0;
    confirmState.answer = false;
    const { wrapper, router, store } = await mountHost('/', () => {
      const seeded = useAppShellStore();
      // The leave protocol only gates a business surface with an open tab.
      seeded.openTab({
        module: 'goal',
        route: '/goals',
        title: 'Goals',
        titleKey: MODULE_TITLE_KEYS.goal,
        intent: 'deeplink',
      });
    });
    const input = wrapper.get('[data-testid="text-entry-probe"]');
    (input.element as HTMLInputElement).value = 'draft in progress';
    store.setSurfaceStatus('dirty');

    // A dirty surface refuses to leave unless the user confirms; declining the
    // confirmation must leave the committed URL, the selection and the draft
    // exactly as they were.
    const before = router.currentRoute.value.fullPath;
    await wrapper.get('[data-testid="mobile-tab-me"]').trigger('click');
    await flushPromises();

    expect(confirmState.calls).toHaveLength(1);
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(wrapper.get('[data-testid="mobile-tab-business"]').attributes('aria-current')).toBe(
      'page',
    );
    expect(
      (wrapper.get('[data-testid="text-entry-probe"]').element as HTMLInputElement).value,
    ).toBe('draft in progress');
    expect(store.surfaceStatus).toBe('dirty');
    expect(store.businessControl).toBeNull();

    // A busy surface is refused outright (no confirmation dialog), and the
    // committed URL still does not move.
    confirmState.calls.length = 0;
    store.setSurfaceStatus('busy');
    await wrapper.get('[data-testid="mobile-tab-ai"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(0);
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-tab-business"]').attributes('aria-current')).toBe(
      'page',
    );
  });

  it('collapses the bottom bar while a soft keyboard is open and restores it when it closes', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    const viewport = installVisualViewport({ height: 800 });
    try {
      const { wrapper } = await mountHost('/', undefined, { attachTo: document.body });
      const nav = wrapper.get('[data-testid="mobile-bottom-nav"]');
      const shell = wrapper.get('[data-testid="mobile-shell"]');
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');

      const input = wrapper.get('[data-testid="text-entry-probe"]');
      (input.element as HTMLInputElement).focus();
      expect(document.activeElement).toBe(input.element);
      viewport.set(480);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('true');
      // v-show hides the bar in place, restoring it on blur without remounting.
      expect(nav.attributes('style')).toContain('display: none');

      viewport.set(800);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      expect(nav.attributes('style') ?? '').not.toContain('display: none');

      // Focusing a non-text control or a viewport that did not shrink never
      // collapses the bar.
      (input.element as HTMLInputElement).blur();
      const button = document.createElement('button');
      document.body.appendChild(button);
      button.focus();
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      button.remove();
    } finally {
      viewport.restore();
    }
  });
});

describe('shell fork keyboard helpers', () => {
  it('detects a soft keyboard only when the visual viewport is meaningfully inset', () => {
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 800, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 780, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    // Panned visual viewport: the offset counts toward the covered area.
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 600, visualOffsetTop: 200 }),
    ).toBe(false);
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: null, visualOffsetTop: 0 }),
    ).toBe(false);
  });

  it('treats only editable text controls as text entry', () => {
    const text = document.createElement('input');
    text.type = 'text';
    expect(isTextEntryElement(text)).toBe(true);

    const search = document.createElement('input');
    search.type = 'search';
    expect(isTextEntryElement(search)).toBe(true);

    const readOnly = document.createElement('input');
    readOnly.type = 'text';
    readOnly.readOnly = true;
    expect(isTextEntryElement(readOnly)).toBe(false);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(isTextEntryElement(checkbox)).toBe(false);

    const button = document.createElement('button');
    expect(isTextEntryElement(button)).toBe(false);

    const textarea = document.createElement('textarea');
    expect(isTextEntryElement(textarea)).toBe(true);
    textarea.readOnly = true;
    expect(isTextEntryElement(textarea)).toBe(false);

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    expect(isTextEntryElement(editable)).toBe(true);

    expect(isTextEntryElement(null)).toBe(false);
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
