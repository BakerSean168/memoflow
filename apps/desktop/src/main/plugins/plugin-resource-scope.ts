/**
 * Scoped, reversible registrations for one plugin resource owner.
 *
 * Borrowed from Cordis `ctx.effect()` and VS Code `ExtensionContext.subscriptions`:
 * a subscription, a live generation, a connection or a pending operation is
 * registered with the scope that owns it, and one release unwinds them all.
 * MemoFlow keeps one scope per existing owner (plugin runtime generation,
 * memory contribution manager, Profile memory composition) instead of adding a
 * second plugin runtime.
 *
 * Contract:
 * - Release runs in registration order, so the invalidation registered first
 *   retires a generation before its tools and connections unwind.
 * - `release()` is idempotent and returns the same promise: repeated
 *   disable/uninstall/Profile-switch teardown never releases a resource twice.
 * - One failing resource never skips the rest and never rejects the release.
 *   The failure is reported instead, because a Profile switch must not be held
 *   open by a plugin that cannot release cleanly.
 * - Registering after release disposes immediately, so a late reconciliation
 *   cannot leave a live subscription behind a closed owner.
 */
export type PluginResourceRelease = () => void | Promise<void>;

export interface PluginResourceReleaseFailure {
  readonly label: string;
  readonly error: unknown;
}

export interface PluginResourceReleaseReport {
  /** Resources whose release completed during this call. */
  readonly released: number;
  /** Resources that threw while releasing; the remaining ones still ran. */
  readonly failed: readonly PluginResourceReleaseFailure[];
}

export interface PluginResourceScopeStats {
  /** Registrations accepted while the scope was live. */
  readonly registered: number;
  readonly released: number;
  readonly failed: number;
  /** Resources the scope still holds. */
  readonly active: number;
}

export interface PluginResourceScope {
  /**
   * Registers one reversible resource. The returned disposer is idempotent and
   * may be called before `release()` without releasing anything twice.
   */
  track(release: PluginResourceRelease, label?: string): () => void;
  release(): Promise<PluginResourceReleaseReport>;
  stats(): PluginResourceScopeStats;
  readonly released: boolean;
  readonly label: string;
}

interface TrackedResource {
  readonly label: string;
  readonly release: PluginResourceRelease;
  released: boolean;
}

export function createPluginResourceScope(label = 'plugin-resources'): PluginResourceScope {
  const resources: TrackedResource[] = [];
  let registered = 0;
  let released = 0;
  let failed = 0;
  let releasePromise: Promise<PluginResourceReleaseReport> | undefined;
  let isReleased = false;

  const runDetached = (resource: TrackedResource) => {
    void Promise.resolve()
      .then(() => resource.release())
      .catch(() => {
        failed += 1;
      });
  };

  const scope: PluginResourceScope = {
    label,
    get released() {
      return isReleased;
    },
    track(release, resourceLabel) {
      const resource: TrackedResource = {
        label: resourceLabel ?? `${label}:${registered + 1}`,
        release,
        released: false,
      };
      if (isReleased) {
        // Late registration: the owner is gone, so release now rather than
        // keeping a live subscription behind a released scope.
        resource.released = true;
        released += 1;
        runDetached(resource);
        return () => {};
      }
      resources.push(resource);
      registered += 1;
      return () => {
        const index = resources.indexOf(resource);
        if (index >= 0) resources.splice(index, 1);
        if (resource.released) return;
        resource.released = true;
        released += 1;
        runDetached(resource);
      };
    },
    release() {
      if (releasePromise) return releasePromise;
      isReleased = true;
      const pending = resources.splice(0);
      releasePromise = (async () => {
        const failures: PluginResourceReleaseFailure[] = [];
        for (const resource of pending) {
          if (resource.released) continue;
          resource.released = true;
          try {
            await resource.release();
            released += 1;
          } catch (error) {
            failed += 1;
            failures.push({ label: resource.label, error });
          }
        }
        return { released: released, failed: failures };
      })();
      return releasePromise;
    },
    stats() {
      return {
        registered,
        released,
        failed,
        active: resources.filter((resource) => !resource.released).length,
      };
    },
  };
  return scope;
}
