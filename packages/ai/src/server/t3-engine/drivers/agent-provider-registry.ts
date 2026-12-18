// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type { Driver } from '../provider-core/driver';
import {
  AgentProviderRegistry,
  type AgentProviderCreateInput,
  type AgentProviderDefinition,
} from '../provider-core/provider-registry';
import { AcpRegistryDriver } from '../provider-acp-registry/driver';
import { acpRegistryAdapter } from '../provider-acp-registry/adapter';
import { customAcpLaunch } from './custom-acp/launch';
import { createClaudeDriver, claudeProviderMetadata } from './claude/driver';
import { createCodexDriver, codexProviderMetadata } from './codex/driver';
import { createPiDriver, piProviderMetadata } from './pi/driver';

/**
 * Port of `apps/server/src/provider/builtInDrivers.ts` — the drivers this build
 * ships — plus the user-added ACP Agent kind.
 *
 * Slice 1 shipped the registry type but nothing registered more than Codex, so
 * the registry was not on the execution path (issue #1325 slice 2 debt). This
 * file closes that debt: every kind `LocalAgentRuntime` can host is registered
 * here, and the runtime resolves a driver through the registry instead of a
 * hard-coded switch. A user-added ACP Agent is one kind (`custom-acp`) whose
 * launch configuration lives on its saved instance, matching T3's split between
 * a driver kind and a user-configured instance.
 *
 * Registration stays cheap: each definition is a factory, and no definition
 * probes, spawns, persists or reads a credential.
 */

function codexDefinition(): AgentProviderDefinition {
  return {
    kind: codexProviderMetadata.kind,
    displayName: codexProviderMetadata.displayName,
    origin: 'built-in',
    createDriver: ({ connection, cwd }) => createCodexDriver(connection, cwd),
  };
}

function claudeDefinition(): AgentProviderDefinition {
  return {
    kind: claudeProviderMetadata.kind,
    displayName: claudeProviderMetadata.displayName,
    origin: 'built-in',
    createDriver: ({ connection, cwd }) => createClaudeDriver(connection, cwd),
  };
}

function piDefinition(): AgentProviderDefinition {
  return {
    kind: piProviderMetadata.kind,
    displayName: piProviderMetadata.displayName,
    origin: 'built-in',
    createDriver: ({ connection, cwd }) => createPiDriver(connection, cwd),
  };
}

/** ACP protocol drivers that keep their own native session negotiation profile. */
function acpProtocolDefinition(kind: 'dsh' | 'antigravity'): AgentProviderDefinition {
  return {
    kind,
    displayName: kind === 'dsh' ? 'DSH' : 'Antigravity (AGY)',
    origin: 'built-in',
    createDriver: ({ connection, cwd, openStream }) =>
      new AcpRegistryDriver(connection, cwd, openStream),
  };
}

/** Validated generic stable-v1 ACP providers (Gemini, OpenCode, Goose). */
function validatedAcpDefinition(kind: 'gemini' | 'opencode' | 'goose'): AgentProviderDefinition {
  const adapter = acpRegistryAdapter(kind);
  if (!adapter) throw new Error(`ACP provider '${kind}' has no registry metadata`);
  return {
    kind,
    displayName: adapter.metadata.label,
    origin: 'built-in',
    createDriver: ({ connection, cwd, openStream }) =>
      new AcpRegistryDriver(connection, cwd, openStream),
  };
}

/**
 * A user-added ACP Agent.
 *
 * The definition is a *kind*, not one user's Agent: the launch arguments and the
 * credential environment variable name come from the saved instance, so any ACP
 * Agent a user configures is served by this single registered kind. The
 * credential value is resolved per spawn through the host vault handle.
 *
 * Its `origin` is `built-in` because the *driver* ships with MemoFlow (it is part
 * of the local Agent contract); what a user adds is an *instance* of it. T3 draws
 * the same line: `acpRegistry` is a built-in driver, and a custom Agent is a
 * registry entry inside it.
 */
function customAcpDefinition(): AgentProviderDefinition {
  return {
    kind: 'custom-acp',
    displayName: 'Custom ACP Agent',
    origin: 'built-in',
    createDriver: (input: AgentProviderCreateInput) =>
      new AcpRegistryDriver(
        input.connection,
        input.cwd,
        input.openStream,
        customAcpLaunch(input.connection, input.resolveCredential),
      ),
  };
}

/** Registration order is the order Settings and the composer rail present. */
export function builtInAgentProviderDefinitions(): AgentProviderDefinition[] {
  return [
    codexDefinition(),
    claudeDefinition(),
    piDefinition(),
    acpProtocolDefinition('dsh'),
    acpProtocolDefinition('antigravity'),
    validatedAcpDefinition('gemini'),
    validatedAcpDefinition('opencode'),
    validatedAcpDefinition('goose'),
    customAcpDefinition(),
  ];
}

/** The registry a host starts with; a host may add its own kinds before running. */
export function createDefaultAgentProviderRegistry(): AgentProviderRegistry {
  const registry = new AgentProviderRegistry();
  for (const definition of builtInAgentProviderDefinitions()) registry.register(definition);
  return registry;
}

/**
 * Build a driver through the registry's registered definition.
 *
 * The per-kind implementations live in `drivers/` (T3's `Drivers/`), and each
 * registry entry owns its own factory. A kind absent from the registry is
 * unavailable rather than silently built, so a build that ships no driver for a
 * kind cannot execute it and a restricted registry can replace any definition.
 */
export function createRegisteredAgentDriver(
  registry: AgentProviderRegistry,
  input: AgentProviderCreateInput,
): Driver | undefined {
  return registry.get(input.connection.driver)?.createDriver(input);
}
