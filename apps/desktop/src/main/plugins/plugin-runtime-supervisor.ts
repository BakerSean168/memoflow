import type { PluginInstallation } from './plugin-registry';
import { PluginRegistry } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { PluginInstaller, parsePluginSource } from './plugin-installer';

/** Thin host port for local providers, iframe disposal and event subscription cleanup. */
export interface PluginRuntimeHandle {
  tools: readonly PluginTool[];
  dispose(): Promise<void>;
}
export interface PluginRuntimeHost {
  start(installation: Readonly<PluginInstallation>): Promise<PluginRuntimeHandle>;
  removeCode(installation: Readonly<PluginInstallation>): Promise<void>;
  deleteData(pluginId: string): Promise<void>;
  setSourceDisabled(pluginId: string, disabled: boolean): Promise<void>;
}

/**
 * One supervisor per profile. The lifecycle is
 * not_installed -> installed -> enabling -> enabled -> disabled -> (uninstall),
 * with `disabled -> enabling` as the only re-entry edge. Stop invalidates
 * handles before awaiting resource teardown, so late calls fail on generation.
 */
export class PluginRuntimeSupervisor {
  private readonly handles = new Map<string, PluginRuntimeHandle>();
  private readonly busy = new Set<string>();
  constructor(
    readonly registry: PluginRegistry,
    readonly tools: PluginToolRegistry,
    private readonly installer: PluginInstaller,
    private readonly host: PluginRuntimeHost,
    /** Called after generation++ so sandboxed UI frames can be torn down. */
    private readonly onInvalidated?: (pluginId: string) => void,
  ) {}
  private async exclusive<T>(id: string, action: () => Promise<T>) {
    if (this.busy.has(id)) throw new Error('CONFLICT');
    this.busy.add(id);
    try {
      return await action();
    } finally {
      this.busy.delete(id);
    }
  }
  async install(source: string) {
    // One repository is one plugin: reject a repeat before downloading a second copy.
    const parsed = parsePluginSource(source);
    if (
      [...this.registry.installations.values()].some(
        (installation) => installation.repository === parsed.repository,
      )
    )
      throw new Error('ALREADY_INSTALLED');
    const installed = await this.installer.install(source);
    if (this.registry.installations.has(installed.manifest.id))
      throw new Error('ALREADY_INSTALLED');
    const record: PluginInstallation = {
      ...installed,
      state: 'installed',
      generation: 1,
    };
    await this.registry.save(record);
    return record;
  }
  async enable(id: string) {
    return this.exclusive(id, async () => {
      const record = this.registry.installations.get(id);
      if (!record) throw new Error('NOT_INSTALLED');
      if (record.state === 'enabled') return;
      if (record.state !== 'installed' && record.state !== 'disabled')
        throw new Error('INVALID_STATE');
      const previous = record.state;
      record.generation++;
      record.state = 'enabling';
      await this.registry.save({ ...record });
      let handle: PluginRuntimeHandle | undefined;
      try {
        handle = await this.host.start(record);
        this.tools.register(
          record.manifest,
          record.generation,
          () => this.registry.installations.get(id)?.generation ?? -1,
          handle.tools,
        );
        await this.host.setSourceDisabled(id, false);
        record.state = 'enabled';
        await this.registry.save({ ...record });
        this.handles.set(id, handle);
      } catch (error) {
        record.generation++;
        this.tools.unregister(id);
        await handle?.dispose();
        record.state = previous;
        await this.registry.save({ ...record });
        throw error;
      }
    });
  }
  private async stop(id: string) {
    const record = this.registry.installations.get(id);
    if (!record) return;
    if (record.state === 'installed' || record.state === 'disabled') return;
    record.generation++;
    this.onInvalidated?.(id);
    this.tools.unregister(id);
    const handle = this.handles.get(id);
    this.handles.delete(id);
    try {
      record.state = 'disabled';
      await this.registry.save({ ...record });
      await this.host.setSourceDisabled(id, true);
    } finally {
      await handle?.dispose();
    }
  }
  async disable(id: string) {
    return this.exclusive(id, () => this.stop(id));
  }
  async uninstall(id: string) {
    return this.exclusive(id, async () => {
      await this.stop(id);
      const record = this.registry.installations.get(id);
      if (!record) return;
      await this.host.removeCode(record);
      await this.registry.remove(id);
    });
  }
  async deleteData(id: string) {
    return this.exclusive(id, async () => {
      await this.stop(id);
      await this.host.deleteData(id);
    });
  }
  async destroy() {
    for (const id of this.registry.installations.keys()) await this.disable(id);
  }
}
