// @vitest-environment happy-dom
/**
 * Cross-boundary regression: shell navigation entry → route → plugin host frame.
 *
 * The page contribution is the BodySense package's real `contributes.pages[0]`
 * record (manifest at /data/home/projects/bodysense-wt-embed/manifest.json,
 * read 2026-12-07). The rest of that draft manifest (activation array,
 * ui.bridge string, network object) predates the current host contract, so the
 * fixture is a minimal valid manifest around the verbatim page record and runs
 * through the real main-process projection before reaching the renderer.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { computed, defineComponent, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginChannels } from '@memoflow/desktop-contracts';
import {
  PluginManifestSchema,
  PluginManagementListResponseSchema,
} from '@memoflow/plugin-contracts';
import WindowHeader, {
  type WindowHeaderCapsule,
} from '@memoflow/app-vue/layouts/shell/WindowHeader.vue';
import { pluginNavCapsules } from '@memoflow/app-vue/layouts/shell/plugin-nav-capsules';
import { Target } from '@lucide/vue';
import { createPluginManagementService } from '../../main/plugins/plugin-management';
import { createPluginNavigation } from './plugin-navigation';
import { pluginRoutes } from './routes';

const bridgeInvoke = vi.hoisted(() => vi.fn());
const bridgeOn = vi.hoisted(() => vi.fn());
const bridgeOff = vi.hoisted(() => vi.fn());

vi.mock('../platform/electron-bridge', () => ({
  requireElectronBridge: () => ({ invoke: bridgeInvoke, on: bridgeOn, off: bridgeOff }),
}));

const BODYSENSE_PAGE = {
  id: 'body',
  title: '身体',
  path: '/plugins/bodysense/body',
  view: 'main',
};

function bodysenseManifest() {
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: 'bodysense.body',
    version: '0.1.0',
    publisher: { id: 'bodysense' },
    engines: { memoflowPluginApi: '>=1.0.0 <2.0.0' },
    platforms: ['desktop'],
    activation: 'manual',
    artifacts: ['ui/index.html'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: { imports: [], exports: [] },
    context: { datasets: [] },
    contributes: { pages: [BODYSENSE_PAGE] },
  });
}

/** Production projection path: manifest → management summary → nav targets. */
function managementList(state: 'enabled' | 'disabled') {
  const manifest = bodysenseManifest();
  const registry = {
    installations: new Map([
      [
        manifest.id,
        {
          manifest,
          repository: 'https://example.invalid/bodysense',
          codeDirectory: '/code/bodysense.body/0.1.0',
          state,
          generation: 1,
        },
      ],
    ]),
    grantSetFor: () => ({ imports: [], exports: [] }),
    saveGrants: async () => undefined,
  };
  const service = createPluginManagementService({
    registry: registry as never,
    supervisor: {} as never,
  });
  const response = PluginManagementListResponseSchema.parse(service.listRequest({}));
  if (!response.ok) throw new Error('management list failed');
  return response;
}

function uiSession(pluginId: string) {
  return {
    ok: true,
    session: {
      session: 'session-1',
      protocolVersion: 1,
      plugin: { id: pluginId, version: '0.1.0' },
      generation: 1,
      url: 'memoflow-plugin://bodysense.body/0.1.0/ui/index.html?session=session-1',
      capabilities: [],
      datasets: [],
      selection: { revision: 0, entities: [] },
    },
  };
}

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { expand: 'Expand', collapse: 'Collapse' },
      setting: { title: 'Settings' },
      nav: {
        capsule: {
          goal: 'Goals',
          task: 'Tasks',
          note: 'Notes',
          reminder: 'Reminders',
          notification: 'Notifications',
        },
      },
      pluginManagement: {
        back: 'Back',
        title: 'Plugins',
        subtitle: 'Installed plugins',
        loading: 'Loading',
        retry: 'Retry',
        errors: { LOAD_FAILED: 'Failed', INVALID_RESPONSE: 'Bad response', INTERNAL: 'Error' },
        empty: { title: 'No plugins', description: 'Install one' },
        state: { enabled: 'Enabled' },
        summary: {
          imports: '{count} imports',
          exports: '{count} exports',
          pages: '{count} pages',
          cards: '{count} cards',
        },
        actions: { enable: 'Enable', disable: 'Disable', uninstall: 'Uninstall', grants: 'Grants' },
      },
      shell: {
        showSidePanel: 'Show side panel',
        hideSidePanel: 'Hide side panel',
        moduleNav: 'Module navigation',
        moduleWithCount: '{name}, {count} items',
        previewModule: 'Preview {name}',
        window: { minimize: 'Minimize', maximize: 'Maximize', close: 'Close' },
      },
    },
  },
});

async function mountShell() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: defineComponent({ name: 'ShellOutlet', setup: () => () => h(RouterView) }),
        children: pluginRoutes,
      },
      {
        path: '/:pathMatch(.*)*',
        component: defineComponent({ name: 'EmptyScene', setup: () => () => h('div') }),
      },
    ],
  });
  const navigation = createPluginNavigation({ invoke: bridgeInvoke });
  await navigation.refresh();

  const Host = defineComponent({
    name: 'ShellHost',
    setup() {
      const capsules = computed<WindowHeaderCapsule[]>(() => [
        { id: 'goal', label: 'Goals', route: '/goals', icon: Target },
        ...pluginNavCapsules(navigation.entries.value, router.currentRoute.value.path),
      ]);
      return () =>
        h('div', [
          h(WindowHeader, {
            rightPanelOpen: true,
            capsules: capsules.value,
            onOpenModule: (payload: { route: string }) => void router.push(payload.route),
          }),
          h(RouterView),
        ]);
    },
  });

  const wrapper = mount(Host, { global: { plugins: [router, i18n] } });
  await router.isReady();
  await flushPromises();
  return { wrapper, router, navigation };
}

describe('plugin page navigation', () => {
  beforeEach(() => {
    bridgeInvoke.mockReset();
    bridgeOn.mockReset();
    bridgeOff.mockReset();
    // happy-dom gives custom-protocol iframes no contentWindow; Electron does.
    Object.defineProperty(window.HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get: () => ({ closed: false, postMessage: vi.fn() }),
    });
  });

  it('lists enabled plugin pages as business navigation entries', async () => {
    bridgeInvoke.mockImplementation(async (channel: string) => {
      if (channel === PluginChannels.MANAGEMENT_LIST) return managementList('enabled');
      return { ok: true };
    });

    const { wrapper } = await mountShell();
    const entry = wrapper.get('[data-testid="capsule-nav-plugin:bodysense.body:body"]');
    expect(entry.text()).toContain('身体');
    // Host entries carry no summary preview affordance.
    expect(
      wrapper.find('[data-testid="capsule-preview-plugin:bodysense.body:body"]').exists(),
    ).toBe(false);
    wrapper.unmount();
  });

  it('hides pages of disabled plugins and keeps prior entries when the listing fails', async () => {
    bridgeInvoke.mockResolvedValueOnce(managementList('disabled'));
    const navigation = createPluginNavigation({ invoke: bridgeInvoke });
    await navigation.refresh();
    expect(navigation.entries.value).toEqual([]);

    bridgeInvoke.mockResolvedValueOnce(managementList('enabled'));
    await navigation.refresh();
    expect(navigation.entries.value.map((entry) => entry.route)).toEqual([
      '/plugins/bodysense/body',
    ]);

    bridgeInvoke.mockRejectedValueOnce(new Error('listing unavailable'));
    await navigation.refresh();
    expect(navigation.entries.value.map((entry) => entry.route)).toEqual([
      '/plugins/bodysense/body',
    ]);
  });

  it('retries an unavailable first listing and joins the current refresh instead of a cached route', async () => {
    const navigation = createPluginNavigation({ invoke: bridgeInvoke });
    const path = BODYSENSE_PAGE.path;
    bridgeInvoke.mockRejectedValueOnce(new Error('listing unavailable'));
    await expect(navigation.resolvePluginIdForPath(path)).resolves.toBeUndefined();
    bridgeInvoke.mockResolvedValueOnce(managementList('enabled'));
    await expect(navigation.resolvePluginIdForPath(path)).resolves.toBe('bodysense.body');
    let finish!: (value: unknown) => void;
    bridgeInvoke.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const refresh = navigation.refresh();
    const lookup = navigation.resolvePluginIdForPath(path);
    finish(managementList('disabled'));
    await refresh;
    await expect(lookup).resolves.toBeUndefined();
    expect(bridgeInvoke).toHaveBeenCalledTimes(3);
  });

  it('joins a refresh that supersedes the first route lookup', async () => {
    const navigation = createPluginNavigation({ invoke: bridgeInvoke });
    let first!: (value: unknown) => void;
    let latest!: (value: unknown) => void;
    bridgeInvoke
      .mockReturnValueOnce(
        new Promise((resolve) => {
          first = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          latest = resolve;
        }),
      );
    const lookup = navigation.resolvePluginIdForPath(BODYSENSE_PAGE.path);
    const refresh = navigation.refresh();
    first(managementList('disabled'));
    await flushPromises();
    latest(managementList('enabled'));
    await refresh;
    await expect(lookup).resolves.toBe('bodysense.body');
  });

  it('opens the plugin host frame from the entry and keeps the entry selected', async () => {
    bridgeInvoke.mockImplementation(async (channel: string) => {
      if (channel === PluginChannels.MANAGEMENT_LIST) return managementList('enabled');
      if (channel === PluginChannels.UI_OPEN_SESSION) return uiSession('bodysense.body');
      if (channel === PluginChannels.CARDS_READ) return { ok: true, cards: [] };
      return { ok: true };
    });

    const { wrapper, router } = await mountShell();
    await wrapper.get('[data-testid="capsule-nav-plugin:bodysense.body:body"]').trigger('click');
    // The lazy host view import resolves outside the microtask queue.
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/plugins/bodysense/body'));
    await flushPromises();
    await nextTick();

    // The declared page path is the URL; the plugin id comes from the listing.
    expect(router.currentRoute.value.params.pluginId).toBe('bodysense');
    expect(
      bridgeInvoke.mock.calls.some(
        ([channel, payload]) =>
          channel === PluginChannels.UI_OPEN_SESSION &&
          (payload as { pluginId?: string }).pluginId === 'bodysense.body',
      ),
    ).toBe(true);

    const frame = wrapper.get('iframe.plugin-host__frame');
    expect(frame.attributes('src')).toContain(
      'memoflow-plugin://bodysense.body/0.1.0/ui/index.html',
    );
    expect(
      wrapper
        .get('[data-testid="capsule-nav-plugin:bodysense.body:body"]')
        .attributes('aria-current'),
    ).toBe('page');

    wrapper.unmount();
  });
});
