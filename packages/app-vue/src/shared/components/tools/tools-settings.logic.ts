/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/web/src/components/settings/toolsSettings.logic.ts
 *
 * Current status: orphaned. No host imports this module after the Tools settings
 * partition was retired; it is retained alongside its orphaned Vue callers only
 * until a later cleanup slice removes them and does not reflect active behavior.
 */
import {
  isSuggestedMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerTransport,
} from '@memoflow/ai-contracts';

const MCP_SERVER_GROUPS = ['signed-in', 'needs-sign-in', 'other'] as const;
export type McpServerGroup = (typeof MCP_SERVER_GROUPS)[number];

export type McpServerNoteKind =
  | 'signed-in-turned-off'
  | 'signed-in-local'
  | 'signed-in-insecure'
  | 'unreachable'
  | 'headers'
  | 'no-sign-in'
  | 'local'
  | 'insecure'
  | 'turned-off';

export type McpServerNoteTone = 'ready' | 'muted' | 'warning' | 'error';

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

function fileDisplayName(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf(
  configs: Readonly<Record<string, McpServerConfig>>,
  name: string,
): McpServerConfig | undefined {
  return Object.prototype.hasOwnProperty.call(configs, name) ? configs[name] : undefined;
}

export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === 'signed-in') return 'signed-in';
  const unavailable = server.unavailable === 'labs-off' ? undefined : server.unavailable;
  return server.signIn === 'signed-out' && unavailable === undefined ? 'needs-sign-in' : 'other';
}

export function mcpServerNote(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
): McpServerNote | null {
  if (server.signIn === 'signed-in') {
    switch (server.unavailable) {
      case 'turned-off':
        return { kind: 'signed-in-turned-off', tone: 'warning' };
      case 'runs-locally':
        return { kind: 'signed-in-local', tone: 'warning' };
      case 'insecure-address':
        return { kind: 'signed-in-insecure', tone: 'warning' };
      case 'labs-off':
      default:
        return null;
    }
  }

  if (classifyMcpServerGroup(server) === 'needs-sign-in') return null;

  switch (server.unavailable) {
    case 'turned-off':
      return { kind: 'turned-off', tone: 'muted' };
    case 'runs-locally':
      return { kind: 'local', tone: 'ready' };
    case 'insecure-address':
      return { kind: 'insecure', tone: 'warning' };
    case 'labs-off':
    default:
      if (server.signIn === 'unreachable') {
        return { kind: 'unreachable', tone: 'error' };
      }
      if (server.signIn === 'no-sign-in') {
        return config?.transport.type === 'http' && config.transport.headers.length > 0
          ? { kind: 'headers', tone: 'ready' }
          : { kind: 'no-sign-in', tone: 'ready' };
      }
      return null;
  }
}

function serverSortRank(server: McpGatewayServer): number {
  if (server.signIn === 'signed-in') {
    return server.unavailable === undefined || server.unavailable === 'labs-off' ? 0 : 1;
  }
  switch (server.unavailable) {
    case 'turned-off':
      return 3;
    case 'insecure-address':
      return 2;
    case 'runs-locally':
      return 1;
    case 'labs-off':
    default:
      return server.signIn === 'unreachable' ? 0 : 1;
  }
}

export function groupMcpServers(servers: ReadonlyArray<McpGatewayServer>): {
  readonly groups: ReadonlyArray<GroupedMcpServers>;
  readonly showGroupHeaders: boolean;
} {
  const buckets = new Map<McpServerGroup, Array<McpGatewayServer>>();
  for (const server of servers) {
    const group = classifyMcpServerGroup(server);
    const list = buckets.get(group);
    if (list) list.push(server);
    else buckets.set(group, [server]);
  }

  const groups: Array<GroupedMcpServers> = [];
  for (const group of MCP_SERVER_GROUPS) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    groups.push({
      group,
      servers: [...list].sort(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== 'other');
  return { groups, showGroupHeaders };
}

export function gatewayOffImpact(
  enabled: boolean,
  servers: ReadonlyArray<McpGatewayServer>,
): 'sign-in-and-use' | 'sign-in' | 'use' | null {
  if (enabled) return null;
  let hasSignedIn = false;
  let hasSignedOut = false;
  for (const server of servers) {
    if (server.unavailable !== 'labs-off') continue;
    if (server.signIn === 'signed-in') hasSignedIn = true;
    else if (server.signIn === 'signed-out') hasSignedOut = true;
  }
  if (hasSignedIn && hasSignedOut) return 'sign-in-and-use';
  if (hasSignedOut) return 'sign-in';
  if (hasSignedIn) return 'use';
  return null;
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === 'stdio' ? transport.env : transport.headers;

function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === 'http' || saved.type === 'http') {
    return found.type === 'http' && saved.type === 'http' && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

export function isAgentMcpServerAdded(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

export function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerAdded(server, configs) ? 1 : 0;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(', ');
}

export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join('\n');
}
