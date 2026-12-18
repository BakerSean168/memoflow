/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcp/resolveAgentTools.ts
 */
import {
  applyThreadToolOverrides,
  isHostMcpServer,
  isSkillDisabled,
  mcpServerTransportSummary,
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSettingsSnapshot,
  type AgentToolsSkill,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
} from '@memoflow/ai-contracts';
import type { McpProviderSessionTools } from './mcp-session';

export function resolveAgentTools(
  settings: AgentToolsSettingsSnapshot,
  threadOverrides?: ThreadToolOverrides,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(settings, threadOverrides);
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({ name, transport: server.transport }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => !isHostMcpServer(settings, name),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].sort();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].sort();
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && disabledAgentMcpServers.length === 0
      ? ''
      : JSON.stringify({ servers, disabledSkills, disabledAgentMcpServers });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

export function listAgentTools(input: {
  readonly settings: AgentToolsSettingsSnapshot;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly skills?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly providers: ReadonlyArray<string>;
  }>;
}): AgentToolsList {
  const effective = applyThreadToolOverrides(input.settings, input.overrides);
  const mcpServers = Object.entries(input.settings.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => ({
      name,
      summary: mcpServerTransportSummary(server.transport),
      definedBy: 'settings',
      settingsEnabled: server.enabled,
      enabled: effective.mcpServers[name]!.enabled,
    }))
    .sort(byName);
  const skills: AgentToolsSkill[] = (input.skills ?? [])
    .map((skill) => {
      const settingsEnabled = !isSkillDisabled(input.settings.disabledSkills, skill.name);
      const enabled = !isSkillDisabled(effective.disabledSkills, skill.name);
      return {
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        providers: [...skill.providers],
        settingsEnabled,
        enabled,
      };
    })
    .sort(byName);
  return { mcpServers, skills };
}
