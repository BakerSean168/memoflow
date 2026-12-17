import { createHash } from 'node:crypto';
import type { PluginContribution, PluginContributionKind } from './plugin-contributions';

/** Access a user can explicitly grant to one plugin memory contribution. */
export type PluginMemoryAccess = 'read' | 'read_write';

export interface PluginMemoryConsentSource {
  readonly pluginId: string;
  readonly contributionKind: PluginContributionKind;
  readonly contribution: PluginContribution;
  readonly consentKey: string;
  /** Rotates on uninstall/reinstall so a same-name package cannot inherit consent. */
  readonly installationId?: string;
}

export interface PluginMemoryAuthorizationGrant {
  readonly access: PluginMemoryAccess;
  readonly consentKey: string;
}

/**
 * Host-owned authorization port. Production derives this from durable Agent
 * bindings; absence denies every contribution. The grant carries the exact
 * consent key so an update that changes operations/exports cannot reuse it.
 */
export interface PluginMemoryAuthorizationPort {
  grantFor(source: PluginMemoryConsentSource): PluginMemoryAuthorizationGrant | undefined;
  subscribe?(listener: () => void): () => void;
}

/**
 * Binding identity for one contribution declaration. It is stable across
 * process restarts and plugin updates, but rotates when the consent surface,
 * installation identity or contribution id changes.
 */
export function pluginMemoryGrantKey(
  pluginId: string,
  contributionId: string,
  consentKey: string,
  installationId?: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'plugin-memory',
        pluginId,
        contributionId,
        consentKey,
        installationId ?? null,
      ]),
    )
    .digest('hex');
}
