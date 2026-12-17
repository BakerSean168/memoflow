import type { MemoryCallContext, MemoryProviderPort } from '@memoflow/ai';
import type {
  MemoryCapabilities,
  MemoryFailure,
  MemorySourceDescriptor,
} from '@memoflow/ai-contracts';
import { createPluginMemoryLifecycle } from './plugin-memory-lifecycle';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginRegistry } from './plugin-registry';
import type { PluginToolRegistry } from './plugin-tool-registry';
import type { PluginContributionKind } from './plugin-contributions';

export type {
  PluginMemoryAccess,
  PluginMemoryAuthorizationGrant,
  PluginMemoryAuthorizationPort,
  PluginMemoryConsentSource,
} from './plugin-memory-authorization';
export { pluginMemoryGrantKey } from './plugin-memory-authorization';

export interface PluginMemorySourceDiscovery {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly contributionKind: PluginContributionKind;
  readonly displayName: string;
  readonly description?: string;
  readonly contractVersion: 1;
  readonly consentKey: string;
  readonly declaredCapabilities: MemoryCapabilities;
  readonly capabilities: MemoryCapabilities;
  readonly authorization?: import('./plugin-memory-authorization').PluginMemoryAccess;
  readonly available: boolean;
}

export interface PluginMemoryDestinationOk {
  readonly status: 'ok';
  readonly destinationRef: string;
  readonly displayName: string;
  readonly access: import('./plugin-memory-authorization').PluginMemoryAccess;
}
export type PluginMemoryDestination = MemoryFailure | PluginMemoryDestinationOk;

/** Structurally compatible with M05 `MemorySource`. */
export interface PluginMemorySource {
  readonly descriptor: MemorySourceDescriptor;
  readonly grantKey: string;
  readonly generation: AbortSignal;
  select?(context: MemoryCallContext): Promise<PluginMemoryDestination>;
  open(
    destinationRef: string,
    signal: AbortSignal,
  ): MemoryProviderPort | Promise<MemoryProviderPort>;
}

export interface PluginMemorySourceManagerDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'subscribeGrants'>;
  readonly tools: Pick<PluginToolRegistry, 'checkCapability' | 'invokeHostOnly'>;
  readonly supervisor?: Pick<PluginRuntimeSupervisor, 'addInvalidationListener'>;
  readonly authorization?: import('./plugin-memory-authorization').PluginMemoryAuthorizationPort;
}

/**
 * Builds a per-profile source manager. M11 passes the same registry, tool
 * registry and supervisor used by `composePlugins`, derives `authorization`
 * from durable Agent bindings, and calls `dispose()` during Profile teardown.
 * M18 consumes the same registration/invalidation boundary.
 *
 * `sources()` exposes only callable, authorized contributions.
 * `bindingSources()` exposes declared destinations so an explicit bind is the
 * consent gesture; opening one is still denied until the grant is committed.
 *
 * Every subscription and live contribution generation is owned by one resource
 * scope, so a repeated `dispose()` never releases a subscription twice and a
 * throwing subscriber cannot leave the others registered.
 */
export function createPluginMemorySourceManager(deps: PluginMemorySourceManagerDeps) {
  return createPluginMemoryLifecycle(deps);
}

export type PluginMemorySourceManager = ReturnType<typeof createPluginMemorySourceManager>;
