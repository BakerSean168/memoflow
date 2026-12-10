import { CODEX_DRIVER_KIND, codexProviderMetadata, createCodexDriver } from './codex/driver';
import {
  AgentProviderRegistry,
  type AgentProviderDefinition,
} from './provider-core/provider-registry';

/**
 * Port of `apps/server/src/provider/builtInDrivers.ts` for the provider
 * registry skeleton.
 *
 * T3 lists ten built-in drivers there, each a `ProviderDriver` object with
 * `driverKind`, `metadata` and `create`. MemoFlow registers the one driver this
 * slice can wire without touching its execution path; Codex keeps its native
 * app-server factory, and registration only exposes that existing factory.
 */
export const codexAgentProvider: AgentProviderDefinition = {
  kind: CODEX_DRIVER_KIND,
  displayName: codexProviderMetadata.displayName,
  origin: 'built-in',
  createDriver: ({ connection, cwd }) => createCodexDriver(connection, cwd),
};

/** The registry a host starts with; custom providers are added at runtime later. */
export function createDefaultAgentProviderRegistry(): AgentProviderRegistry {
  const registry = new AgentProviderRegistry();
  registry.register(codexAgentProvider);
  return registry;
}
