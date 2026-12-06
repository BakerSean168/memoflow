import type { PluginInstallation } from './plugin-registry';
import type { PluginTool } from './plugin-tool-registry';

/**
 * Host-owned source of local tools for one plugin installation. A provider is
 * the only place a runtime (e.g. a future sidecar adapter) attaches tools, so
 * the composition root and host stay closed as providers are added.
 */
export interface PluginLocalToolProvider {
  toolsFor(
    installation: Readonly<PluginInstallation>,
  ): readonly PluginTool[] | Promise<readonly PluginTool[]>;
  /**
   * Optional teardown for providers that own a process or other resources.
   * The composition root calls it after the runtime handle's own dispose when
   * a plugin is disabled, uninstalled or the profile shuts down.
   */
  dispose?(installation: Readonly<PluginInstallation>): Promise<void>;
}

/**
 * One provider per plugin id. Registry, generation and manifest validation stay
 * in `PluginToolRegistry`; this registry only routes ids to providers.
 */
export class PluginLocalToolProviderRegistry {
  private readonly map = new Map<string, PluginLocalToolProvider>();

  /** A second provider for the same id is a composition bug, not a last-wins. */
  register(pluginId: string, provider: PluginLocalToolProvider): void {
    if (this.map.has(pluginId)) throw new Error('DUPLICATE_PROVIDER');
    this.map.set(pluginId, provider);
  }

  /** Live view: providers registered before an enable are visible to it. */
  get providers(): ReadonlyMap<string, PluginLocalToolProvider> {
    return this.map;
  }
}

/**
 * Composes providers into the host's `toolsFor` face: an unregistered plugin
 * yields no tools, and a provider failure is rethrown so the supervisor's
 * existing enable rollback observes it. Tool validation is not repeated here.
 */
export function createLocalToolsFor(providers: ReadonlyMap<string, PluginLocalToolProvider>) {
  return async (installation: Readonly<PluginInstallation>): Promise<readonly PluginTool[]> => {
    const provider = providers.get(installation.manifest.id);
    return provider ? provider.toolsFor(installation) : [];
  };
}
