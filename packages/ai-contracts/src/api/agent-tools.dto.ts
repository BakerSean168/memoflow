/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/agentTools.ts, packages/contracts/src/provider.ts,
 * and packages/shared/src/agentTools.ts.
 *
 * This module is the surviving Tool/MCP contract surface on main. It also owns
 * MemoFlow-specific MCP gateway and settings shapes (for example the
 * `McpGateway*` and `AgentToolsSettings*` schemas) that have no upstream
 * equivalent and are MemoFlow code, not ports. The MCP discovery/secrets/
 * gateway/OAuth runtime that once consumed these contracts was retired with the
 * local MCP host, so only these shared shapes remain here.
 */
import { z } from 'zod';
import { ProjectIdSchema } from '../base-schemas';
import { LocalAgentDriverSchema } from './local-agent.dto';

export const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u;
export const MCP_SERVER_NAME_MAX_CHARS = 48;
export const HOST_MCP_SERVER_NAME = 'memoflow';
export const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  HOST_MCP_SERVER_NAME,
  'memoflow-direct',
  't3-code',
  't3-code-direct',
]);

export const McpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MCP_SERVER_NAME_MAX_CHARS)
  .regex(MCP_SERVER_NAME_PATTERN, 'Invalid MCP server name')
  .refine((name) => !RESERVED_MCP_SERVER_NAMES.has(name), 'MCP server name is reserved.');
export type McpServerName = z.infer<typeof McpServerNameSchema>;

export const McpServerVariableSchema = z.object({
  name: z.string().trim().min(1),
  value: z.string().default(''),
  sensitive: z.boolean().default(false),
  valueRedacted: z.boolean().optional(),
  storedAs: z
    .object({
      server: z.string().trim().min(1),
      variable: z.string().trim().min(1),
    })
    .optional(),
});
export type McpServerVariable = z.infer<typeof McpServerVariableSchema>;

export const McpStdioTransportSchema = z.object({
  type: z.literal('stdio'),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  env: z.array(McpServerVariableSchema).default([]),
});
export type McpStdioTransport = z.infer<typeof McpStdioTransportSchema>;

export const McpServerOAuthSchema = z.object({
  clientId: z.string().trim().min(1),
  issuer: z.string().trim().min(1).optional(),
  tokenEndpoint: z.string().trim().min(1).optional(),
  clientSecret: z
    .object({
      value: z.string().default(''),
      sensitive: z.boolean().default(false),
      valueRedacted: z.boolean().optional(),
      storedAs: z.object({ server: z.string().trim().min(1) }).optional(),
    })
    .optional(),
});
export type McpServerOAuth = z.infer<typeof McpServerOAuthSchema>;

export const McpHttpTransportSchema = z.object({
  type: z.literal('http'),
  url: z.string().trim().min(1),
  headers: z.array(McpServerVariableSchema).default([]),
  oauth: McpServerOAuthSchema.optional(),
});
export type McpHttpTransport = z.infer<typeof McpHttpTransportSchema>;

export const McpServerTransportSchema = z.discriminatedUnion('type', [
  McpStdioTransportSchema,
  McpHttpTransportSchema,
]);
export type McpServerTransport = z.infer<typeof McpServerTransportSchema>;

export const McpServerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  transport: McpServerTransportSchema,
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpServerProjectOverrideSchema = z.object({
  enabled: z.boolean().default(true),
  transport: McpServerTransportSchema.optional(),
});
export type McpServerProjectOverride = z.infer<typeof McpServerProjectOverrideSchema>;

export const McpServersSchema = z.record(McpServerNameSchema, McpServerConfigSchema);
export type McpServers = z.infer<typeof McpServersSchema>;

export const McpServerProjectOverridesSchema = z.record(
  McpServerNameSchema,
  McpServerProjectOverrideSchema,
);
export type McpServerProjectOverrides = z.infer<typeof McpServerProjectOverridesSchema>;

export const DisabledSkillsSchema = z.array(z.string().trim().min(1)).default([]);
export type DisabledSkills = z.infer<typeof DisabledSkillsSchema>;

export const ThreadToolOverridesSchema = z.object({
  mcpServers: z.record(z.string().trim().min(1), z.boolean()).optional(),
  skills: z.record(z.string().trim().min(1), z.boolean()).optional(),
});
export type ThreadToolOverrides = z.infer<typeof ThreadToolOverridesSchema>;

export interface ResolvedMcpServer {
  readonly name: McpServerName;
  readonly transport: McpServerTransport;
}

export function mcpServerVariableRecord(
  variables: ReadonlyArray<McpServerVariable>,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const variable of variables) {
    if (variable.valueRedacted === true && variable.value.length === 0) continue;
    record[variable.name] = variable.value;
  }
  return record;
}

export function mcpServerTransportSummary(transport: McpServerTransport): string {
  return transport.type === 'stdio'
    ? [transport.command, ...transport.args].join(' ')
    : transport.url;
}

export const AgentToolsListInputSchema = z.object({
  conversationId: z.string().trim().min(1).optional(),
});
export type AgentToolsListInput = z.infer<typeof AgentToolsListInputSchema>;

export const AgentToolsMcpServerSchema = z.object({
  name: McpServerNameSchema,
  summary: z.string(),
  definedBy: z.enum(['settings', 'project']),
  settingsEnabled: z.boolean(),
  enabled: z.boolean(),
});
export type AgentToolsMcpServer = z.infer<typeof AgentToolsMcpServerSchema>;

export const AgentToolsSkillSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  providers: z.array(z.string()),
  settingsEnabled: z.boolean(),
  enabled: z.boolean(),
});
export type AgentToolsSkill = z.infer<typeof AgentToolsSkillSchema>;

export const AgentToolsListSchema = z.object({
  mcpServers: z.array(AgentToolsMcpServerSchema),
  skills: z.array(AgentToolsSkillSchema),
});
export type AgentToolsList = z.infer<typeof AgentToolsListSchema>;

export const AgentMcpServerSourceSchema = z.object({
  agent: z.string(),
  driver: LocalAgentDriverSchema,
  file: z.string(),
  project: z.string().optional(),
  disabled: z.boolean().optional(),
});
export type AgentMcpServerSource = z.infer<typeof AgentMcpServerSourceSchema>;

export const AgentMcpServerSchema = z.object({
  name: z.string(),
  transport: McpServerTransportSchema.optional(),
  unsupported: z.literal('sse').optional(),
  valuesToEnter: z.array(z.string()),
  dropped: z.array(z.string()),
  sources: z.array(AgentMcpServerSourceSchema),
  icon: z.string().optional(),
});
export type AgentMcpServer = z.infer<typeof AgentMcpServerSchema>;

export const AgentMcpServersSchema = z.object({
  servers: z.array(AgentMcpServerSchema),
});
export type AgentMcpServers = z.infer<typeof AgentMcpServersSchema>;

const mcpServerNameBase = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, MCP_SERVER_NAME_MAX_CHARS) || 'server';

const numberedMcpServerName = (base: string, suffix: number) =>
  `${base.slice(0, MCP_SERVER_NAME_MAX_CHARS - String(suffix).length - 1)}-${suffix}`;

export function suggestMcpServerName(name: string, taken: ReadonlySet<string>): string {
  const base = mcpServerNameBase(name);
  const free = (candidate: string) =>
    !taken.has(candidate) && !RESERVED_MCP_SERVER_NAMES.has(candidate);
  if (free(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = numberedMcpServerName(base, suffix);
    if (free(candidate)) return candidate;
  }
}

export function isSuggestedMcpServerName(name: string, candidate: string): boolean {
  if (RESERVED_MCP_SERVER_NAMES.has(candidate)) return false;
  const base = mcpServerNameBase(name);
  const suffix = Number(/-(\d+)$/.exec(candidate)?.[1]);
  return candidate === base || (suffix >= 2 && candidate === numberedMcpServerName(base, suffix));
}

export const McpGatewayUnavailableReasonSchema = z.enum([
  'turned-off',
  'labs-off',
  'runs-locally',
  'insecure-address',
]);
export type McpGatewayUnavailableReason = z.infer<typeof McpGatewayUnavailableReasonSchema>;

export const McpGatewayServerSchema = z.object({
  name: McpServerNameSchema,
  summary: z.string(),
  unavailable: McpGatewayUnavailableReasonSchema.optional(),
  icon: z.string().optional(),
  signIn: z.enum(['signed-in', 'signed-out', 'no-sign-in', 'unreachable']),
});
export type McpGatewayServer = z.infer<typeof McpGatewayServerSchema>;

export const McpGatewayServersSchema = z.object({
  enabled: z.boolean(),
  servers: z.array(McpGatewayServerSchema),
  projectId: ProjectIdSchema.optional(),
});
export type McpGatewayServers = z.infer<typeof McpGatewayServersSchema>;

export const McpServerIconsSchema = z.object({
  icons: z.record(McpServerNameSchema, z.string()),
});
export type McpServerIcons = z.infer<typeof McpServerIconsSchema>;

export const McpGatewayServerInputSchema = z.object({
  server: McpServerNameSchema,
  projectId: ProjectIdSchema.optional(),
});
export type McpGatewayServerInput = z.infer<typeof McpGatewayServerInputSchema>;

export const McpGatewaySignOutInputSchema = z.object({
  server: McpServerNameSchema,
  projectId: ProjectIdSchema.optional(),
  removingFrom: ProjectIdSchema.nullable().optional(),
});
export type McpGatewaySignOutInput = z.infer<typeof McpGatewaySignOutInputSchema>;

export const McpGatewaySignInStartResultSchema = z.object({
  authorizationUrl: z
    .string()
    .trim()
    .min(1)
    .max(16_384)
    .regex(/^https?:\/\//i),
});
export type McpGatewaySignInStartResult = z.infer<typeof McpGatewaySignInStartResultSchema>;

export const McpGatewaySignInCompleteInputSchema = z.object({
  server: McpServerNameSchema,
  projectId: ProjectIdSchema.optional(),
  callbackUrl: z.string().trim().min(1).max(16_384),
});
export type McpGatewaySignInCompleteInput = z.infer<typeof McpGatewaySignInCompleteInputSchema>;

export const AgentToolsSettingsSnapshotSchema = z.object({
  mcpServers: McpServersSchema.default({}),
  disabledSkills: DisabledSkillsSchema.default([]),
  disabledAgentMcpServers: z.array(z.string()).default([]),
  mcpGatewayEnabled: z.boolean().default(true),
  revision: z.number().int().nonnegative().default(0),
});
export type AgentToolsSettingsSnapshot = z.infer<typeof AgentToolsSettingsSnapshotSchema>;

export const McpServersPatchSchema = z.record(
  McpServerNameSchema,
  McpServerConfigSchema.nullable(),
);
export type McpServersPatch = z.infer<typeof McpServersPatchSchema>;

export const AgentToolsSettingsPatchSchema = z.object({
  mcpServers: McpServersPatchSchema.optional(),
  disabledSkills: DisabledSkillsSchema.optional(),
  disabledAgentMcpServers: z.array(z.string()).optional(),
  mcpGatewayEnabled: z.boolean().optional(),
});
export type AgentToolsSettingsPatch = z.infer<typeof AgentToolsSettingsPatchSchema>;

export const AgentToolsCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get_settings') }).strict(),
  z
    .object({
      action: z.literal('update_settings'),
      patch: AgentToolsSettingsPatchSchema,
    })
    .strict(),
  z.object({ action: z.literal('list_agent_mcp_servers') }).strict(),
  z
    .object({
      action: z.literal('list_tools'),
      conversationId: z.string().trim().min(1).optional(),
    })
    .strict(),
  z.object({ action: z.literal('gateway_servers') }).strict(),
  z
    .object({
      action: z.literal('gateway_sign_in_start'),
      server: McpServerNameSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('gateway_sign_in_complete'),
      server: McpServerNameSchema,
      callbackUrl: z.string().trim().min(1).max(16_384),
    })
    .strict(),
  z
    .object({
      action: z.literal('gateway_sign_out'),
      server: McpServerNameSchema,
      removingFrom: z.string().nullable().optional(),
    })
    .strict(),
  z.object({ action: z.literal('server_icons') }).strict(),
]);
export type AgentToolsCommand = z.infer<typeof AgentToolsCommandSchema>;

// ── Shared pure helpers (from t3code/packages/shared/src/agentTools.ts) ────

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

export function isHostMcpServer(
  settings: Pick<AgentToolsSettingsSnapshot, 'mcpServers'>,
  name: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(settings.mcpServers, name);
}

export function isAgentMcpServerOff(
  settings: Pick<AgentToolsSettingsSnapshot, 'disabledAgentMcpServers' | 'mcpServers'>,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isHostMcpServer(settings, name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(
      ([name, on]) => Object.prototype.hasOwnProperty.call(other, name) && other[name] === on,
    )
  );
}

export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

export function applyThreadToolOverrides<
  Tools extends Pick<AgentToolsSettingsSnapshot, 'disabledSkills' | 'mcpServers'>,
>(effective: Tools, overrides: ThreadToolOverrides | undefined): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.prototype.hasOwnProperty.call(servers, name)
        ? { ...server, enabled: servers[name]! }
        : server,
    ]),
  ) as Tools['mcpServers'];
  const disabledSet = new Set(effective.disabledSkills.map((s) => s.toLowerCase()));
  const nextDisabled = [...effective.disabledSkills];
  for (const [skillName, on] of Object.entries(skills)) {
    const lower = skillName.toLowerCase();
    if (on && disabledSet.has(lower)) {
      disabledSet.delete(lower);
      const idx = nextDisabled.findIndex((s) => s.toLowerCase() === lower);
      if (idx >= 0) nextDisabled.splice(idx, 1);
    } else if (!on && !disabledSet.has(lower)) {
      disabledSet.add(lower);
      nextDisabled.push(skillName);
    }
  }
  return { ...effective, mcpServers, disabledSkills: nextDisabled };
}
