import type {
  PluginContextSourceContribution,
  PluginManifest,
  PluginMemoryContribution,
} from '@memoflow/plugin-contracts';

type PluginContribution = PluginContextSourceContribution | PluginMemoryContribution;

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
