import type { PluginInstallation } from './plugin-registry';
import { PluginRegistry, pluginDesiredEnabled } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { gt } from 'semver';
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
  /** Installs and updates publish code directories; they never run concurrently. */
  private installTail: Promise<unknown> = Promise.resolve();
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
  private serialized<T>(action: () => Promise<T>): Promise<T> {
    const run = this.installTail.then(action, action);
    this.installTail = run.catch(() => {});
    return run;
  }
  async install(source: string) {
    return this.serialized(async () => {
      // One repository is one plugin: reject a repeat before downloading a second copy.
      const parsed = parsePluginSource(source);
      if (
        [...this.registry.installations.values()].some(
          (installation) => installation.repository === parsed.repository,
        )
      )
        throw new Error('ALREADY_INSTALLED');
      const installed = await this.installer.install(source);
      const record: PluginInstallation = {
        ...installed,
        state: 'installed',
        desiredEnabled: false,
        generation: 1,
      };
      try {
        if (this.registry.installations.has(installed.manifest.id))
          throw new Error('ALREADY_INSTALLED');
        await this.registry.save(record);
      } catch (error) {
        // Registration failed after publishing code: remove the orphan so a
        // retry is not blocked by a leftover directory. A same-directory
        // repeat belongs to the existing installation and stays.
        if (
          this.registry.installations.get(record.manifest.id)?.codeDirectory !==
          record.codeDirectory
        )
          await this.host.removeCode(record).catch(() => {});
        throw error;
      }
      return record;
    });
  }
  /**
   * Atomic in-place upgrade from the installed repository: new code is
   * downloaded and verified before the running plugin stops, grants and data
   * are preserved, retired datasets are pruned by registry.save and the old code
   * directory is removed only after the new record lands.
   */
  async update(id: string) {
    return this.serialized(async () => {
      const existing = this.registry.installations.get(id);
      if (!existing) throw new Error('NOT_INSTALLED');
      const installed = await this.installer.install(existing.repository);
      try {
        if (installed.manifest.id !== id) throw new Error('UPDATE_ID_MISMATCH');
        if (!gt(installed.manifest.version, existing.manifest.version))
          throw new Error('ALREADY_UP_TO_DATE');
      } catch (error) {
        if (installed.codeDirectory !== existing.codeDirectory)
          await this.host.removeCode({ ...existing, ...installed }).catch(() => {});
        throw error;
      }
      return this.exclusive(id, async () => {
        const current = this.registry.installations.get(id);
        if (!current) {
          await this.host.removeCode({ ...existing, ...installed }).catch(() => {});
          throw new Error('NOT_INSTALLED');
        }
        const desiredEnabled = pluginDesiredEnabled(current);
        await this.stop(id, true);
        const record: PluginInstallation = {
          ...installed,
          state: desiredEnabled ? 'disabled' : 'installed',
          desiredEnabled,
          startFailed: false,
          generation: current.generation + 1,
        };
        try {
          await this.registry.save(record);
        } catch (error) {
          await this.host.removeCode(record).catch(() => {});
          await this.registry
            .save({
              ...current,
              state: desiredEnabled ? 'disabled' : current.state,
              desiredEnabled,
            })
            .catch(() => {});
          if (desiredEnabled) await this.enableLocked(id).catch(() => {});
          throw error;
        }
        if (current.codeDirectory !== record.codeDirectory) await this.host.removeCode(current);
        if (desiredEnabled) await this.enableLocked(id);
        return this.registry.installations.get(id) ?? record;
      });
    });
  }
  async enable(id: string) {
    return this.exclusive(id, () => this.enableLocked(id));
  }
  private async enableLocked(id: string) {
    const record = this.registry.installations.get(id);
    if (!record) throw new Error('NOT_INSTALLED');
    if (record.state === 'enabled') return;
    if (record.state !== 'installed' && record.state !== 'disabled')
      throw new Error('INVALID_STATE');
    const previous = record.state;
    record.generation++;
    record.state = 'enabling';
    record.desiredEnabled = true;
    record.startFailed = false;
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
      record.startFailed = true;
      await this.registry.save({ ...record });
      throw error;
    }
  }
  private async stop(id: string, preserveIntent = false) {
    const record = this.registry.installations.get(id);
    if (!record) return;
    if (!preserveIntent) {
      record.desiredEnabled = false;
      record.startFailed = false;
    }
    if (record.state === 'installed' || record.state === 'disabled') {
      if (!preserveIntent) await this.registry.save({ ...record });
      return;
    }
    // Legacy enabled rows must capture intent before their runtime is stopped.
    if (preserveIntent) record.desiredEnabled = pluginDesiredEnabled(record);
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
  /** Only the host's explicit development startup option may call this before restore. */
  async stageDevelopmentUpdate(id: string, archive: string): Promise<void> {
    await this.exclusive(id, async () => {
      const record = this.registry.installations.get(id);
      if (!record) throw new Error('NOT_INSTALLED');
      if (record.state === 'enabled' || record.state === 'enabling')
        throw new Error('INVALID_STATE');
      const update = await this.installer.stageDevelopmentUpdate(
        archive,
        record.manifest,
        record.repository,
      );
      if (!update) return;
      try {
        await this.registry.save({ ...record, ...update, generation: record.generation + 1 });
      } catch (error) {
        if (update.codeDirectory !== record.codeDirectory)
          await this.host.removeCode({ ...record, ...update }).catch(() => {});
        throw error;
      }
    });
  }
  /** Restore each opted-in plugin through the ordinary verified start path. */
  async restoreEnabled(): Promise<void> {
    for (const [id, record] of this.registry.installations) {
      if (!pluginDesiredEnabled(record)) continue;
      try {
        await this.enable(id);
      } catch {
        // A broken plugin must not prevent the Profile from opening. The
        // management row retains its intent and a retryable failure marker.
      }
    }
  }
  async destroy() {
    for (const id of this.registry.installations.keys()) {
      await this.exclusive(id, () => this.stop(id, true));
    }
  }
}
