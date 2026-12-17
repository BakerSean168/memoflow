import type {
  PluginMemoryAccess,
  PluginMemoryAuthorizationGrant,
  PluginMemoryConsentSource,
} from './plugin-memory-authorization';
import { contributionConsentKey, type PluginContribution } from './plugin-contributions';

/**
 * Test-only authorization double. Production derives grants from durable Agent
 * bindings; this store keeps the same exact-consent-key semantics for isolated
 * contribution discovery and call-adapter tests.
 */
export function createPluginMemoryAuthorizationStore() {
  const grants = new Map<string, PluginMemoryAuthorizationGrant>();
  const listeners = new Set<() => void>();
  const key = (pluginId: string, contributionId: string) => `${pluginId}\0${contributionId}`;
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Observers cannot veto a committed host authorization change.
      }
    }
  };
  return {
    grant(
      pluginId: string,
      contribution: PluginContribution,
      access: PluginMemoryAccess,
    ): PluginMemoryAuthorizationGrant {
      const consentKey = contributionConsentKey(pluginId, contribution);
      const grant = { access, consentKey };
      grants.set(key(pluginId, contribution.id), grant);
      notify();
      return grant;
    },
    revoke(pluginId: string, contributionId: string): void {
      if (grants.delete(key(pluginId, contributionId))) notify();
    },
    clear(): void {
      if (grants.size === 0) return;
      grants.clear();
      notify();
    },
    grantFor(source: PluginMemoryConsentSource): PluginMemoryAuthorizationGrant | undefined {
      const grant = grants.get(key(source.pluginId, source.contribution.id));
      return grant && grant.consentKey === source.consentKey ? grant : undefined;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
