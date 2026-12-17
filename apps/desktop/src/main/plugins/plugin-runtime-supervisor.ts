import type { PluginInstallation } from './plugin-registry';
import { PluginRegistry, pluginDesiredEnabled } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { gt } from 'semver';
import { PluginInstaller, parsePluginSource } from './plugin-installer';
import { createPluginResourceScope, type PluginResourceScope } from './plugin-resource-scope';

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
 *
 * Each running generation owns one resource scope: its handle, the tools
 * registered for that generation and any listener the host attached. Teardown
 * invalidates the generation first, then releases the scope, so the retired
 * generation can never observe or deliver a late result (Cordis effect order).
 */
export class PluginRuntimeSupervisor {
  private readonly handles = new Map<string, PluginRuntimeHandle>();
  /** One scope per enabled generation; released exactly once on stop/update. */
  private readonly generations = new Map<string, PluginResourceScope>();
  /**
   * Cumulative per-plugin generation accounting. It is host diagnostics, not
   * plugin data: repeated enable/disable, update, uninstall and shutdown must
   * register and release the same number of generations.
   */
  private readonly generationCounts = new Map<string, { started: number; released: number }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private closing = false;
  private shutdown: Promise<void> | null = null;
  /**
   * Shutdown signal for downloads and staging. Destroy aborts it before draining,
   * so a stalled GitHub response can never hold the module teardown open.
   */
  private readonly stopController = new AbortController();
  /** Installs and updates publish code directories; they never run concurrently. */
  private installTail: Promise<unknown> = Promise.resolve();
  private readonly invalidationListeners = new Set<(pluginId: string) => void>();
  constructor(
    readonly registry: PluginRegistry,
    readonly tools: PluginToolRegistry,
    private readonly installer: PluginInstaller,
    private readonly host: PluginRuntimeHost,
    /** Called after generation++ so sandboxed UI frames can be torn down. */
    onInvalidated?: (pluginId: string) => void,
  ) {
    if (onInvalidated) this.invalidationListeners.add(onInvalidated);
  }
  /**
   * Host-only listener for stop/update/uninstall/enable-rollback invalidation.
   * Memory/contribution managers use it to abort generations before teardown.
   */
  addInvalidationListener(listener: (pluginId: string) => void): () => void {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  }
  private notifyInvalidated(pluginId: string) {
    for (const listener of [...this.invalidationListeners]) {
      try {
        listener(pluginId);
      } catch {
        // One observer must not keep the remaining runtimes alive.
      }
    }
  }
  private requireInstallation(id: string): PluginInstallation {
    const record = this.registry.installations.get(id);
    if (!record) throw new Error('NOT_INSTALLED');
    return record;
  }

  private countGeneration(id: string, field: 'started' | 'released') {
    const counts = this.generationCounts.get(id) ?? { started: 0, released: 0 };
    this.generationCounts.set(id, { ...counts, [field]: counts[field] + 1 });
  }

  /**
   * Host diagnostics for lifecycle accounting: how many runtime generations a
   * plugin started and how many were released. A balanced pair proves repeated
   * enable/disable, update and shutdown never leaked a registration.
   */
  lifecycleCounts(id: string): { readonly started: number; readonly released: number } {
    return this.generationCounts.get(id) ?? { started: 0, released: 0 };
  }

  private async exclusive<T>(id: string, action: () => Promise<T>) {
    // Shutdown owns every plugin; a new lifecycle request must not start a
    // runtime that its drain has already passed.
    if (this.closing || this.inFlight.has(id)) throw new Error('CONFLICT');
    // Register ownership before any host code can request teardown.
    const run = Promise.resolve().then(action);
    this.inFlight.set(id, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(id);
    }
  }
  private serialized<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('CONFLICT'));
    const run = this.installTail.then(() => {
      if (this.closing) throw new Error('CONFLICT');
      return action();
    });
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
      // Download and verify into staging; nothing under the installation root
      // is replaced until identity and duplicate checks below pass.
      const staged = await this.installer.stage(source, this.stopController.signal);
      try {
        return await this.exclusive(staged.manifest.id, async () => {
          if (this.registry.installations.has(staged.manifest.id))
            throw new Error('ALREADY_INSTALLED');
          this.registry.assertDatasetClaims(staged.manifest);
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
          return this.requireInstallation(record.manifest.id);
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
      const existing = this.requireInstallation(id);
      const staged = await this.installer.stage(existing.repository, this.stopController.signal);
      try {
        if (staged.manifest.id !== id) throw new Error('UPDATE_ID_MISMATCH');
        return await this.exclusive(id, async () => {
          const current = this.requireInstallation(id);
          // A development update may have completed while the download was pending.
          if (!gt(staged.manifest.version, current.manifest.version))
            throw new Error('ALREADY_UP_TO_DATE');
          this.registry.assertDatasetClaims(staged.manifest);
          const desiredEnabled = pluginDesiredEnabled(current);
          await this.stop(id, true);
          let record: PluginInstallation | undefined;
          try {
            const installed = await this.installer.commit(staged);
            record = {
              ...installed,
              state: desiredEnabled ? 'disabled' : 'installed',
              desiredEnabled,
              startFailed: false,
              generation: current.generation + 1,
            };
            await this.registry.save(record);
          } catch (error) {
            // The previous version is still registered and on disk. Its stop
            // snapshot already contains the preserved intent and new generation.
            if (record) await this.host.removeCode(record).catch(() => {});
            if (current.state === 'enabled' && !this.closing)
              await this.enableLocked(id).catch(() => {});
            throw error;
          }
          if (current.codeDirectory !== record.codeDirectory) await this.host.removeCode(current);
          if (desiredEnabled && !this.closing) await this.enableLocked(id);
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
    const record = this.requireInstallation(id);
    // An `enabled` record with a live handle is the only true no-op. A stop
    // whose persistence failed can leave a stale `enabled` snapshot behind no
    // handle; the fast path must never silently claim success for it.
    if (record.state === 'enabled' && this.handles.has(id)) return;
    if (record.state !== 'installed' && record.state !== 'disabled' && record.state !== 'enabled')
      throw new Error('INVALID_STATE');
    const previous = record.state === 'enabled' ? 'disabled' : record.state;
    // An enabling transition never mutates the live record before its write
    // succeeds: a failed `enabling` write leaves memory on the previous state.
    const enabling: PluginInstallation = {
      ...record,
      generation: record.generation + 1,
      state: 'enabling',
      desiredEnabled: true,
      startFailed: false,
    };
    await this.registry.save(enabling);
    // This generation owns everything it starts: its tool registrations and
    // its runtime handle. One ordered disposer releases the tools first, so a
    // caller can never reach a handle that is already being torn down, and the
    // handle is still released when tool removal throws.
    const generation = createPluginResourceScope(`plugin:${id}:${enabling.generation}`);
    let handle: PluginRuntimeHandle | undefined;
    try {
      handle = await this.host.start(enabling);
      const started = handle;
      generation.track(async () => {
        try {
          this.tools.unregister(id);
        } finally {
          await started.dispose();
        }
      }, 'runtime');
      this.tools.register(
        enabling.manifest,
        enabling.generation,
        () => this.registry.installations.get(id)?.generation ?? -1,
        handle.tools,
      );
      await this.host.setSourceDisabled(id, false);
      await this.registry.save({ ...enabling, state: 'enabled' });
      this.handles.set(id, handle);
      this.generations.set(id, generation);
      this.countGeneration(id, 'started');
    } catch (error) {
      // A partial start must not keep a live generation: retire it first, then
      // release whatever was already acquired. Release never rejects, so the
      // rollback record below is always written.
      this.notifyInvalidated(id);
      await generation.release();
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
      generation: current.generation + 1,
      state: 'disabled',
      desiredEnabled: preserveIntent ? pluginDesiredEnabled(current) : false,
      startFailed: preserveIntent ? current.startFailed : false,
    };
    // Retire the live generation before releasing anything: memory sources,
    // tool callers and UI frames observe the advanced generation immediately,
    // so a call that is still in flight can never deliver into the next
    // instance. The scope then releases tools and the handle exactly once,
    // even when persistence below fails.
    const generation = this.generations.get(id);
    this.generations.delete(id);
    this.handles.delete(id);
    this.notifyInvalidated(id);
    this.registry.installations.set(id, stopping);
    // A stale `enabled` record can outlive its scope; its tool registrations
    // must still disappear so no old capability survives the retired generation.
    if (!generation) this.tools.unregister(id);
    try {
      await this.registry.save(stopping);
      await this.host.setSourceDisabled(id, true);
    } finally {
      if (generation) {
        await generation.release();
        this.countGeneration(id, 'released');
      }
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
      const record = this.requireInstallation(id);
      if (record.state === 'enabled' || record.state === 'enabling')
        throw new Error('INVALID_STATE');
      const staged = await this.installer.stageDevelopmentUpdate(
        archive,
        record.manifest,
        record.repository,
        this.stopController.signal,
      );
      if (!staged) return;
      try {
        this.registry.assertDatasetClaims(staged.manifest);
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
   * Close the supervisor for good: stop accepting lifecycle work, cancel any
   * pending download, let every operation already running finish, then stop each
   * plugin independently. A busy plugin must never abort the loop and leave
   * later sidecars alive, and a stalled download must never delay that loop.
   */
  destroy(): Promise<void> {
    this.shutdown ??= this.shutdownAll();
    return this.shutdown;
  }
  private async shutdownAll(): Promise<void> {
    this.closing = true;
    // Signal first, drain second. A download that never ends is canceled here,
    // so the drain below observes an aborted request instead of a live socket,
    // and no plugin can fall back to a second download after the Profile closed.
    this.stopController.abort();
    // A publish that already started still finishes and is awaited: staging and
    // a half-written code directory must never be abandoned for the next Profile.
    await Promise.allSettled([this.installTail, ...this.inFlight.values()]);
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
