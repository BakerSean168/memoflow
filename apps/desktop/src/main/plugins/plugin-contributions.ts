import { createHash } from 'node:crypto';
import type {
  PluginContextSourceContribution,
  PluginManifest,
  PluginMemoryContribution,
} from '@memoflow/plugin-contracts';

export type PluginContributionKind = 'contextSource' | 'memory';
export type PluginContribution = PluginContextSourceContribution | PluginMemoryContribution;

/** Every export referenced by a context-source or memory contribution is host-only. */
export function hostOnlyContributionExports(manifest: PluginManifest): ReadonlySet<string> {
  const exports = new Set<string>();
  const add = (contribution: PluginContribution) => {
    for (const operation of Object.values(contribution.operations)) {
      if (operation) exports.add(operation.export);
    }
  };
  for (const contribution of manifest.contributes?.contextSources ?? []) add(contribution);
  for (const contribution of manifest.contributes?.memory ?? []) add(contribution);
  return exports;
}

export function isHostOnlyContributionExport(
  manifest: PluginManifest,
  capability: string,
): boolean {
  return hostOnlyContributionExports(manifest).has(capability);
}

/**
 * Stable identity of the permission surface a user consented to. Any change to
 * the mapped exports or their declared schemas changes the key, so an update
 * cannot silently widen an existing memory grant.
 */
export function contributionConsentKey(pluginId: string, contribution: PluginContribution): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        pluginId,
        contribution.id,
        contribution.contractVersion,
        contribution.visibility,
        contribution.displayName,
        contribution.description ?? null,
        Object.fromEntries(
          Object.entries(contribution.operations)
            .filter(([, operation]) => operation !== undefined)
            .map(([name, operation]) => [
              name,
              {
                export: operation!.export,
                inputSchema: operation!.inputSchema ?? null,
                outputSchema: operation!.outputSchema ?? null,
              },
            ]),
        ),
      ]),
    )
    .digest('hex');
}
