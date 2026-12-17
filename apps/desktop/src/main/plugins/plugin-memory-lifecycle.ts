import { createHash } from 'node:crypto';
import type { MemoryCallContext, MemoryProviderPort } from '@memoflow/ai';
import type {
  MemoryCapabilities,
  MemoryFailure,
  MemorySourceDescriptor,
} from '@memoflow/ai-contracts';
import type {
  PluginMemoryDestination,
  PluginMemorySource,
  PluginMemorySourceDiscovery,
} from './plugin-memory-contributions';
import {
  collectPluginMemoryDeclarations,
  contributionFor,
  effectiveCapabilities,
  parseContribution,
  type PluginMemoryDeclaration,
} from './plugin-memory-declarations';
import {
  pluginMemoryGrantKey,
  type PluginMemoryAccess,
  type PluginMemoryAuthorizationPort,
} from './plugin-memory-authorization';
import { contributionConsentKey } from './plugin-contributions';
import { createPluginResourceScope } from './plugin-resource-scope';
import {
  createExportProvider,
  createUnavailableProvider,
  type PluginMemoryProviderEntry,
} from './plugin-memory-provider';
import type { PluginRegistry } from './plugin-registry';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginToolRegistry } from './plugin-tool-registry';

export interface PluginMemoryLifecycleDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'subscribeGrants'>;
  readonly tools: Pick<PluginToolRegistry, 'checkCapability' | 'invokeHostOnly'>;
  readonly supervisor?: Pick<PluginRuntimeSupervisor, 'addInvalidationListener'>;
  readonly authorization?: PluginMemoryAuthorizationPort;
}

interface CollectedEntry extends PluginMemoryDeclaration, PluginMemoryProviderEntry {
  readonly access?: PluginMemoryAccess;
  readonly capabilities: MemoryCapabilities;
  readonly available: boolean;
  readonly signature: string;
}

interface ActiveSource {
  readonly signature: string;
  readonly controller: AbortController;
  readonly source: PluginMemorySource;
  readonly entry: CollectedEntry;
  readonly pluginId: string;
}

const failure = (status: MemoryFailure['status']): MemoryFailure => ({ status });

function signatureFor(entry: Omit<CollectedEntry, 'signature'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.pluginId,
        entry.installation.installationId ?? null,
        entry.generation,
        entry.contributionKind,
        entry.contributionId,
        entry.consentKey,
        entry.access ?? null,
        entry.ready,
        entry.available,
      ]),
    )
    .digest('hex');
}

/**
 * Owns the per-Profile lifecycle: declarations become active generations only
 * while the installation, generation, consent signature and grant still agree.
 * `sources()` exposes authorized callable sources; `bindingSources()` exposes
 * declared destinations so an explicit bind can be the consent gesture.
 */
export function createPluginMemoryLifecycle(deps: PluginMemoryLifecycleDeps) {
  const active = new Map<string, ActiveSource>();
  /**
   * Every subscription and live contribution generation belongs to this scope,
   * so Profile teardown releases them in one pass and a repeated dispose is a
   * no-op instead of a second release (Cordis `ctx.effect` / VS Code
   * `context.subscriptions`).
   */
  const scope = createPluginResourceScope('plugin-memory');
  let disposed = false;

  function authorizationFor(
    pluginId: string,
    kind: CollectedEntry['contributionKind'],
    contribution: CollectedEntry['contribution'],
    consentKey: string,
    installationId: string | undefined,
  ): PluginMemoryAccess | undefined {
    const grant = deps.authorization?.grantFor({
      pluginId,
      contributionKind: kind,
      contribution,
      consentKey,
      installationId,
    });
    if (!grant || grant.consentKey !== consentKey) return undefined;
    if (grant.access !== 'read' && grant.access !== 'read_write') return undefined;
    // Context sources are read-only by contract even if a host grant says otherwise.
    return kind === 'contextSource' ? 'read' : grant.access;
  }

  function nextEntry(declaration: PluginMemoryDeclaration): CollectedEntry {
    const installationId = declaration.installation.installationId;
    const access = authorizationFor(
      declaration.pluginId,
      declaration.contributionKind,
      declaration.contribution,
      declaration.consentKey,
      installationId,
    );
    const { declared, effective } = effectiveCapabilities(
      declaration.contributionKind,
      declaration.contribution,
      access,
    );
    const available =
      declaration.ready &&
      access !== undefined &&
      (effective.search === true || effective.get === true);
    const base = {
      ...declaration,
      declaredCapabilities: declared,
      capabilities: effective,
      access,
      available,
    };
    return { ...base, signature: signatureFor(base) };
  }

  function collectEntries(): CollectedEntry[] {
    if (disposed) return [];
    return collectPluginMemoryDeclarations(deps.registry, deps.tools).map(nextEntry);
  }

  function sourceStillCurrent(entry: CollectedEntry, controller: AbortController): boolean {
    if (disposed || controller.signal.aborted) return false;
    const current = active.get(entry.contributionId);
    if (!current || current.controller !== controller || current.signature !== entry.signature) {
      return false;
    }
    const installation = deps.registry.installations.get(entry.pluginId);
    if (
      !installation ||
      installation.state !== 'enabled' ||
      installation.generation !== entry.generation ||
      (installation.installationId ?? null) !== (entry.installation.installationId ?? null)
    ) {
      return false;
    }
    const contribution = contributionFor(
      installation.manifest,
      entry.contributionKind,
      entry.contributionId,
    );
    if (!contribution) return false;
    const parsed = parseContribution(entry.contributionKind, contribution);
    if (!parsed || contributionConsentKey(entry.pluginId, parsed) !== entry.consentKey) {
      return false;
    }
    const access = authorizationFor(
      entry.pluginId,
      entry.contributionKind,
      parsed,
      entry.consentKey,
      installation.installationId,
    );
    return access !== undefined && access === entry.access;
  }

  function createSource(
    entry: CollectedEntry,
    controller: AbortController,
    forBinding = false,
  ): PluginMemorySource {
    const descriptor: MemorySourceDescriptor = {
      sourceId: entry.contributionId,
      contractVersion: 1,
      displayName: entry.contribution.displayName,
      kind: 'external',
      capabilities: forBinding ? entry.declaredCapabilities : entry.capabilities,
    };
    const grantKey = pluginMemoryGrantKey(
      entry.pluginId,
      entry.contributionId,
      entry.consentKey,
      entry.installation.installationId,
    );
    return {
      descriptor,
      grantKey,
      generation: controller.signal,
      async select(context: MemoryCallContext): Promise<PluginMemoryDestination> {
        // Selecting before consent advertises only the declaration. Opening
        // the destination still requires a committed binding and live grant.
        if (controller.signal.aborted || (!forBinding && !sourceStillCurrent(entry, controller))) {
          return failure('unauthorized');
        }
        if (context.signal.aborted) return failure('cancelled');
        return {
          status: 'ok',
          destinationRef: entry.contributionId,
          displayName: entry.contribution.displayName,
          access: descriptor.capabilities.remember ? 'read_write' : 'read',
        };
      },
      open(destinationRef: string, signal: AbortSignal): MemoryProviderPort {
        if (!sourceStillCurrent(entry, controller) || destinationRef !== entry.contributionId) {
          return createUnavailableProvider(entry, 'unauthorized');
        }
        const scopeSignal = AbortSignal.any([signal, controller.signal]);
        return createExportProvider(
          entry,
          controller,
          destinationRef,
          deps.tools,
          () => !scopeSignal.aborted && sourceStillCurrent(entry, controller),
        );
      },
    };
  }

  function reconcile(): CollectedEntry[] {
    const entries = collectEntries();
    const byId = new Map(entries.map((entry) => [entry.contributionId, entry]));
    for (const [id, current] of [...active]) {
      const desired = byId.get(id);
      if (!desired || !desired.ready || desired.signature !== current.signature) {
        current.controller.abort();
        active.delete(id);
      }
    }
    for (const entry of entries) {
      if (!entry.ready) continue;
      const existing = active.get(entry.contributionId);
      if (existing && existing.signature === entry.signature) continue;
      if (existing) {
        existing.controller.abort();
        active.delete(entry.contributionId);
      }
      const controller = new AbortController();
      const source = createSource(entry, controller);
      active.set(entry.contributionId, {
        signature: entry.signature,
        controller,
        source,
        entry,
        pluginId: entry.pluginId,
      });
    }
    return entries;
  }

  function discover(): readonly PluginMemorySourceDiscovery[] {
    return reconcile().map((entry) => ({
      pluginId: entry.pluginId,
      contributionId: entry.contributionId,
      contributionKind: entry.contributionKind,
      displayName: entry.contribution.displayName,
      ...(entry.contribution.description ? { description: entry.contribution.description } : {}),
      contractVersion: 1,
      consentKey: entry.consentKey,
      declaredCapabilities: entry.declaredCapabilities,
      capabilities: entry.capabilities,
      ...(entry.access ? { authorization: entry.access } : {}),
      available: entry.available,
    }));
  }

  function listSources(forBinding: boolean): readonly PluginMemorySource[] {
    const entries = reconcile();
    const ordered: PluginMemorySource[] = [];
    for (const entry of entries) {
      if (!entry.ready || (!forBinding && !entry.available)) continue;
      const current = active.get(entry.contributionId);
      if (current && current.signature === entry.signature) {
        ordered.push(forBinding ? createSource(entry, current.controller, true) : current.source);
      }
    }
    return ordered;
  }

  function sources(): readonly PluginMemorySource[] {
    return listSources(false);
  }

  function bindingSources(): readonly PluginMemorySource[] {
    return listSources(true);
  }

  function refresh(): void {
    reconcile();
  }

  function invalidate(pluginId: string): void {
    for (const [id, current] of [...active]) {
      if (current.pluginId !== pluginId) continue;
      current.controller.abort();
      active.delete(id);
    }
  }

  /**
   * One release unwinds every subscription and live generation. Invalidation
   * happens first so an in-flight export observes an aborted generation before
   * the connections it belongs to disappear; a subscriber that throws cannot
   * keep the remaining ones registered.
   */
  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    for (const current of active.values()) current.controller.abort();
    active.clear();
    await scope.release();
  }

  if (deps.supervisor) {
    scope.track(
      deps.supervisor.addInvalidationListener((pluginId) => invalidate(pluginId)),
      'supervisor-invalidation',
    );
  }
  scope.track(
    deps.registry.subscribeGrants((pluginId) => invalidate(pluginId)),
    'grant-invalidation',
  );
  if (deps.authorization?.subscribe) {
    scope.track(
      deps.authorization.subscribe(() => refresh()),
      'authorization-refresh',
    );
  }

  return {
    discover,
    sources,
    bindingSources,
    refresh,
    invalidate,
    dispose,
    /** Registered/released counts, so lifecycle tests can verify no leak. */
    lifecycleStats: () => scope.stats(),
  };
}

export type PluginMemoryLifecycle = ReturnType<typeof createPluginMemoryLifecycle>;
