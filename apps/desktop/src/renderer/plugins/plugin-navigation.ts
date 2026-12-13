/**
 * Desktop plugin page navigation source.
 *
 * Main projects each installed plugin's `contributes.pages` into structured
 * entries (`plugin:management:list`); this module turns the enabled ones into
 * shell navigation entries and resolves a declared page path back to the
 * plugin that owns it, so the thin host view can open the right session.
 *
 * Failures keep the previous entries (the shell navigation stays as it was) and
 * only log: a plugin listing problem must never produce a broken entry or a
 * blocking dialog.
 */
import { ref, type App, type Ref } from 'vue';
import type { Router } from 'vue-router';
import type { ElectronBridge } from '@memoflow/ipc-client';
import { PLUGIN_NAV_ENTRIES_KEY, type PluginNavEntry } from '@memoflow/app-vue/di/keys';
import { PluginChannels } from '@memoflow/desktop-contracts';
import {
  PluginManagementListResponseSchema,
  type PluginManagementSummary,
} from '@memoflow/plugin-contracts';
import { requireElectronBridge } from '../platform/electron-bridge';

/** One page contribution plus the plugin identity needed to open its UI. */
export interface PluginPageTarget {
  id: string;
  label: string;
  route: string;
  pluginId: string;
  pageId: string;
}

/** Route comparison ignores query/hash and a trailing slash. */
function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? path;
  return bare.length > 1 && bare.endsWith('/') ? bare.slice(0, -1) : bare;
}

/**
 * Enabled plugins only; disabled or not-yet-enabled installations contribute
 * nothing. Pages without a declared path get a canonical host route so every
 * declared page stays reachable through the same host view.
 */
export function buildPluginPageTargets(
  plugins: readonly PluginManagementSummary[],
): PluginPageTarget[] {
  const targets: PluginPageTarget[] = [];
  const claimed = new Set<string>();
  for (const plugin of plugins) {
    if (plugin.state !== 'enabled') continue;
    for (const page of plugin.pageEntries) {
      const route =
        page.path ?? `/plugins/${encodeURIComponent(plugin.id)}/${encodeURIComponent(page.id)}`;
      // Two plugins may declare the same page path; the first enabled one owns it.
      if (claimed.has(route)) continue;
      claimed.add(route);
      targets.push({
        id: `${plugin.id}:${page.id}`,
        label: page.title,
        route,
        pluginId: plugin.id,
        pageId: page.id,
      });
    }
  }
  return targets;
}

export interface PluginNavigation {
  readonly entries: Ref<PluginNavEntry[]>;
  refresh(): Promise<void>;
  /** Plugin id that declared this page path, if the page is currently offered. */
  resolvePluginIdForPath(path: string): Promise<string | undefined>;
}

export function createPluginNavigation(bridge: Pick<ElectronBridge, 'invoke'>): PluginNavigation {
  const entries = ref<PluginNavEntry[]>([]);
  const pluginIdByRoute = new Map<string, string>();
  let revision = 0;
  let loaded = false;
  let activeLoad: Promise<boolean> | null = null;

  /**
   * Starts one listing request. Only the newest request may project entries;
   * an older response resolves `false` so its callers wait for the replacement.
   */
  function startLoad(): Promise<boolean> {
    const current = ++revision;
    const load = (async (): Promise<boolean> => {
      try {
        const raw = await bridge.invoke(PluginChannels.MANAGEMENT_LIST, {});
        const parsed = PluginManagementListResponseSchema.safeParse(raw);
        if (!parsed.success) {
          console.warn('[plugin-navigation] invalid plugin management response');
          return false;
        }
        if (!parsed.data.ok) {
          console.warn('[plugin-navigation] plugin management unavailable', parsed.data.error.code);
          return false;
        }
        if (current !== revision) return false;
        const targets = buildPluginPageTargets(parsed.data.plugins);
        entries.value = targets.map(({ id, label, route }) => ({ id, label, route }));
        pluginIdByRoute.clear();
        for (const target of targets)
          pluginIdByRoute.set(normalizePath(target.route), target.pluginId);
        return true;
      } catch (error) {
        if (current === revision) {
          console.warn('[plugin-navigation] failed to load plugin pages', error);
        }
        return false;
      }
    })();
    activeLoad = load;
    void load.then((ok) => {
      if (activeLoad === load) activeLoad = null;
      // A failed first load stays uncached so the next caller retries instead
      // of pinning an empty mapping for the process lifetime.
      if (ok) loaded = true;
    });
    return load;
  }

  async function refresh(): Promise<void> {
    await startLoad();
  }

  /**
   * Resolve against the newest listing. A refresh already in flight is awaited
   * (including its replacement if a newer one supersedes it), so callers never
   * project the previous mapping onto freshly installed pages.
   */
  async function ensureLoaded(): Promise<void> {
    let joined = false;
    while (activeLoad) {
      joined = true;
      await activeLoad;
    }
    if (loaded || joined) return;
    await startLoad();
  }

  async function resolvePluginIdForPath(path: string): Promise<string | undefined> {
    await ensureLoaded();
    return pluginIdByRoute.get(normalizePath(path));
  }

  return { entries, refresh, resolvePluginIdForPath };
}

let navigation: PluginNavigation | null = null;

/** Process-wide source shared by the shell injection and the plugin host view. */
export function pluginNavigation(): PluginNavigation {
  navigation ??= createPluginNavigation(requireElectronBridge('PluginNavigation'));
  return navigation;
}

/**
 * Bind the source to the app shell and keep it current as routes change:
 * enable/disable/uninstall in the management page is reflected when the shell
 * is shown again. Web bootstrap never calls this.
 */
export function installPluginNavigation(app: App, router: Router): void {
  const source = pluginNavigation();
  app.provide(PLUGIN_NAV_ENTRIES_KEY, source.entries);
  void source.refresh();
  requireElectronBridge('PluginNavigation').on(PluginChannels.MANAGEMENT_CHANGED, () => {
    void source.refresh();
  });
  router.afterEach(() => {
    void source.refresh();
  });
}
