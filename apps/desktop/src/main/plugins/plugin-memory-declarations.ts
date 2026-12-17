import {
  PluginContextSourceContributionSchema,
  PluginMemoryContributionSchema,
  type PluginManifest,
  type PluginMemoryContribution,
} from '@memoflow/plugin-contracts';
import type { MemoryCapabilities } from '@memoflow/ai-contracts';
import type { PluginMemoryAccess } from './plugin-memory-authorization';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';
import type { PluginTool, PluginToolRegistry } from './plugin-tool-registry';
import {
  contributionConsentKey,
  type PluginContribution,
  type PluginContributionKind,
} from './plugin-contributions';

/** One valid, uniquely named declaration from an enabled installation. */
export interface PluginMemoryDeclaration {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly contributionKind: PluginContributionKind;
  readonly contribution: PluginContribution;
  readonly installation: Readonly<PluginInstallation>;
  readonly generation: number;
  readonly consentKey: string;
  readonly declaredCapabilities: MemoryCapabilities;
  readonly ready: boolean;
}

function operationEffect(operation: string): PluginTool['effect'] {
  return operation === 'remember' ? 'write' : 'read';
}

/** Only memory contributions declare `remember`; context sources never do. */
export function rememberOperation(contribution: PluginContribution) {
  return (contribution as PluginMemoryContribution).operations.remember;
}

export function parseContribution(
  kind: PluginContributionKind,
  raw: unknown,
): PluginContribution | undefined {
  const parsed =
    kind === 'memory'
      ? PluginMemoryContributionSchema.safeParse(raw)
      : PluginContextSourceContributionSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function contributionFor(
  manifest: PluginManifest,
  kind: PluginContributionKind,
  contributionId: string,
): PluginContribution | undefined {
  if (kind === 'memory') {
    return manifest.contributes?.memory.find((item) => item.id === contributionId);
  }
  return manifest.contributes?.contextSources.find((item) => item.id === contributionId);
}

export function effectiveCapabilities(
  kind: PluginContributionKind,
  contribution: PluginContribution,
  access: PluginMemoryAccess | undefined,
): { declared: MemoryCapabilities; effective: MemoryCapabilities } {
  const operations = contribution.operations;
  const declared: MemoryCapabilities = {
    ...(operations.search ? { search: true as const } : {}),
    ...(operations.get ? { get: true as const } : {}),
    ...(kind === 'memory' && rememberOperation(contribution) ? { remember: true as const } : {}),
  };
  const effective: MemoryCapabilities = {
    ...(operations.search ? { search: true as const } : {}),
    ...(operations.get ? { get: true as const } : {}),
    ...(kind === 'memory' && rememberOperation(contribution) && access === 'read_write'
      ? { remember: true as const }
      : {}),
  };
  return { declared, effective };
}

function exportsDeclared(
  pluginId: string,
  contribution: PluginContribution,
  declaredExports: ReadonlySet<string>,
): boolean {
  for (const mapped of Object.values(contribution.operations)) {
    if (!mapped) continue;
    if (!mapped.export.startsWith(`plugin.${pluginId}.`) || !declaredExports.has(mapped.export)) {
      return false;
    }
  }
  return true;
}

function toolsReady(
  pluginId: string,
  contribution: PluginContribution,
  tools: Pick<PluginToolRegistry, 'checkCapability'>,
): boolean {
  for (const [operation, mapped] of Object.entries(contribution.operations)) {
    if (!mapped) continue;
    try {
      const access = tools.checkCapability(mapped.export, {
        ownerPluginId: pluginId,
        effect: operationEffect(operation),
        allowHostOnly: true,
      });
      access.assert();
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Collects context-source and memory declarations from enabled installations.
 * A contribution id may name only one source across the whole Profile: a
 * duplicate (including one exposed through an overlapping plugin id) removes
 * every candidate for that id instead of letting manifest order pick a winner.
 */
export function collectPluginMemoryDeclarations(
  registry: Pick<PluginRegistry, 'installations'>,
  tools: Pick<PluginToolRegistry, 'checkCapability'>,
): PluginMemoryDeclaration[] {
  const collected = new Map<string, PluginMemoryDeclaration>();
  const ambiguous = new Set<string>();
  for (const installation of registry.installations.values()) {
    if (installation.state !== 'enabled') continue;
    const pluginId = installation.manifest.id;
    const declaredExports = new Set(installation.manifest.capabilities.exports);
    for (const kind of ['contextSource', 'memory'] as const) {
      const rawList =
        kind === 'memory'
          ? (installation.manifest.contributes?.memory ?? [])
          : (installation.manifest.contributes?.contextSources ?? []);
      for (const raw of rawList) {
        const contribution = parseContribution(kind, raw);
        if (!contribution) continue;
        if (!contribution.id.startsWith(pluginId + '.')) continue;
        if (collected.has(contribution.id)) {
          ambiguous.add(contribution.id);
          continue;
        }
        if (!exportsDeclared(pluginId, contribution, declaredExports)) continue;
        const consentKey = contributionConsentKey(pluginId, contribution);
        const { declared } = effectiveCapabilities(kind, contribution, undefined);
        collected.set(contribution.id, {
          pluginId,
          contributionId: contribution.id,
          contributionKind: kind,
          contribution,
          installation,
          generation: installation.generation,
          consentKey,
          declaredCapabilities: declared,
          ready: toolsReady(pluginId, contribution, tools),
        });
      }
    }
  }
  return [...collected.values()].filter((entry) => !ambiguous.has(entry.contributionId));
}
