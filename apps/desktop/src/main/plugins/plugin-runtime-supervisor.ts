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
  /** Lifecycle work currently owning one plugin; shutdown drains it before stopping. */
  private readonly inFlight = new Set<Promise<unknown>>();
  private closing = false;
  private shutdown: Promise<void> | null = null;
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
    // Shutdown owns every plugin; a new lifecycle request must not start a
    // runtime that its drain has already passed.
    if (this.closing) throw new Error('CONFLICT');
    if (this.busy.has(id)) throw new Error('CONFLICT');
    this.busy.add(id);
    const run = (async () => {
      try {
        return await action();
      } finally {
        this.busy.delete(id);
      }
    })();
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
    }
  }
  private serialized<T>(action: () => Promise<T>): Promise<T> {
    const run = this.installTail.then(action, action);
    this.installTail = run.catch(() => {});
    return run;
  }
  async install(source: string) {
    return this.serialized(async () => {
      if (this.closing) throw new Error('CONFLICT');
      // One repository is one plugin: reject a repeat before downloading a second copy.
      const parsed = parsePluginSource(source);
      if (
        [...this.registry.installations.values()].some(
          (installation) => installation.repository === parsed.repository,
        )
      )
        throw new Error('ALREADY_INSTALLED');
      // Download and verify into staging; nothing under the installation root
      // is replaced until identity and duplicate checks below pass.
      const staged = await this.installer.stage(source);
      try {
        if (this.closing) throw new Error('CONFLICT');
        if (this.registry.installations.has(staged.manifest.id))
          throw new Error('ALREADY_INSTALLED');
        return await this.exclusive(staged.manifest.id, async () => {
          if (this.registry.installations.has(staged.manifest.id))
            throw new Error('ALREADY_INSTALLED');
          const installed = await this.installer.commit(staged);
          const record: PluginInstallation = {
            ...installed,
            state: 'installed',
            desiredEnabled: false,
            generation: 1,
          };
          try {
            await this.registry.save(record);
          } catch (error) {
            // Registration failed after publishing: remove the orphan so a
            // retry is not blocked by a leftover directory.
            await this.host.removeCode(record).catch(() => {});
            throw error;
          }
          return record;
        });
      } finally {
        await this.installer.discard(staged).catch(() => {});
      }
    });
  }
  /**
   * Atomic in-place upgrade from the installed repository: the new package is
   * downloaded and verified into staging, identity and version are checked
   * against the live record, the running plugin stops, and only then is the
   * verified code directory published. Grants and data are preserved, retired
   * datasets are pruned by registry.save and the old code directory is removed
   * only after the new record lands.
   */
  async update(id: string) {
    return this.serialized(async () => {
      if (this.closing) throw new Error('CONFLICT');
      const existing = this.registry.installations.get(id);
      if (!existing) throw new Error('NOT_INSTALLED');
      const staged = await this.installer.stage(existing.repository);
      try {
        if (staged.manifest.id !== id) throw new Error('UPDATE_ID_MISMATCH');
        if (!gt(staged.manifest.version, existing.manifest.version))
          throw new Error('ALREADY_UP_TO_DATE');
        return await this.exclusive(id, async () => {
          const current = this.registry.installations.get(id);
          if (!current) throw new Error('NOT_INSTALLED');
          const desiredEnabled = pluginDesiredEnabled(current);
          await this.stop(id, true);
          const installed = await this.installer.commit(staged);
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
      } finally {
        await this.installer.discard(staged).catch(() => {});
      }
    });
  }
  async enable(id: string) {
    return this.exclusive(id, () => this.enableLocked(id));
  }
  private async enableLocked(id: string) {
    if (this.closing) throw new Error('CONFLICT');
    const record = this.registry.installations.get(id);
    if (!record) throw new Error('NOT_INSTALLED');
    if (record.state === 'enabled') return;
    if (record.state !== 'installed' && record.state !== 'disabled')
      throw new Error('INVALID_STATE');
    const previous = record.state;
    // Never mutate the live record before persistence succeeds: a failed
    // `enabling` write must leave memory and the registry on the previous state.
    const enabling: PluginInstallation = {
      ...record,
      generation: record.generation + 1,
      state: 'enabling',
      desiredEnabled: true,
      startFailed: false,
    };
    await this.registry.save(enabling);
    let handle: PluginRuntimeHandle | undefined;
    try {
      handle = await this.host.start(enabling);
      this.tools.register(
        enabling.manifest,
        enabling.generation,
        () => this.registry.installations.get(id)?.generation ?? -1,
        handle.tools,
      );
      await this.host.setSourceDisabled(id, false);
      await this.registry.save({ ...enabling, state: 'enabled' });
      this.handles.set(id, handle);
    } catch (error) {
      this.tools.unregister(id);
      await handle?.dispose();
      await this.registry.save({
        ...enabling,
        generation: enabling.generation + 1,
        state: previous,
        startFailed: true,
      });
      throw error;
    }
  }
  private async stop(id: string, preserveIntent = false) {
    const current = this.registry.installations.get(id);
    if (!current) return;
    if (current.state === 'installed' || current.state === 'disabled') {
      if (!preserveIntent)
        await this.registry.save({ ...current, desiredEnabled: false, startFailed: false });
      return;
    }
    const stopping: PluginInstallation = {
      ...current,
      // Legacy enabled rows must capture intent before their runtime is stopped.
      generation: current.generation + 1,
      state: 'disabled',
      desiredEnabled: preserveIntent ? pluginDesiredEnabled(current) : false,
      startFailed: preserveIntent ? current.startFailed : false,
    };
    this.onInvalidated?.(id);
    this.tools.unregister(id);
    const handle = this.handles.get(id);
    this.handles.delete(id);
    try {
      await this.registry.save(stopping);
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
      const staged = await this.installer.stageDevelopmentUpdate(
        archive,
        record.manifest,
        record.repository,
      );
      if (!staged) return;
      try {
        const update = await this.installer.commit(staged);
        try {
          await this.registry.save({ ...record, ...update, generation: record.generation + 1 });
        } catch (error) {
          if (update.codeDirectory !== record.codeDirectory)
            await this.host.removeCode({ ...record, ...update }).catch(() => {});
          throw error;
        }
      } finally {
        await this.installer.discard(staged).catch(() => {});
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
  /**
   * Close the supervisor for good: stop accepting lifecycle work, let every
   * operation already running finish, then stop each plugin independently.
   * A busy plugin must never abort the loop and leave later sidecars alive.
   */
  destroy(): Promise<void> {
    this.shutdown ??= this.shutdownAll();
    return this.shutdown;
  }
  private async shutdownAll(): Promise<void> {
    this.closing = true;
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
    for (const id of [...this.registry.installations.keys()]) {
      try {
        await this.stop(id, true);
      } catch {
        // Teardown is per plugin: one failed resource release must not keep the
        // remaining runtimes (or their sidecars) alive.
      }
    }
  }
}
