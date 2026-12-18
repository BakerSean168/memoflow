// Adapted from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream MCP injection recorded in THIRD_PARTY_NOTICES.md.
import type * as schema from '@agentclientprotocol/sdk';
import { mcpServerVariableRecord } from '@memoflow/ai-contracts';
import type { McpProviderSessionTools } from './mcp-session';

export function codexMcpServersFromSessionTools(
  tools: McpProviderSessionTools | undefined,
): Record<string, Record<string, unknown>> {
  if (!tools?.servers.length) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const server of tools.servers) {
    if (server.name === 'memoflow') continue;
    // Dotted `mcp_servers.<name>` keys override only injected servers and preserve user config.toml entries.
    const configKey = `mcp_servers.${server.name}`;
    if (server.transport.type === 'stdio') {
      const env = mcpServerVariableRecord(server.transport.env ?? []);
      result[configKey] = {
        command: server.transport.command,
        args: [...server.transport.args],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    } else {
      const headers = mcpServerVariableRecord(server.transport.headers ?? []);
      result[configKey] = {
        url: server.transport.url,
        ...(Object.keys(headers).length > 0 ? { http_headers: headers } : {}),
      };
    }
  }
  return result;
}

export function claudeMcpServersFromSessionTools(
  tools: McpProviderSessionTools | undefined,
): Record<string, Record<string, unknown>> {
  if (!tools?.servers.length) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const server of tools.servers) {
    if (server.name === 'memoflow') continue;
    if (server.transport.type === 'stdio') {
      const env = mcpServerVariableRecord(server.transport.env ?? []);
      result[server.name] = {
        type: 'stdio',
        command: server.transport.command,
        args: [...server.transport.args],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    } else {
      const headers = mcpServerVariableRecord(server.transport.headers ?? []);
      result[server.name] = {
        type: server.transport.type,
        url: server.transport.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }
  }
  return result;
}

export function acpMcpServersFromSessionTools(
  tools: McpProviderSessionTools | undefined,
  capabilities?: schema.McpCapabilities,
): schema.McpServer[] {
  if (!tools?.servers.length) return [];
  const servers: schema.McpServer[] = [];
  for (const server of tools.servers) {
    if (server.name === 'memoflow') continue;
    if (server.transport.type === 'stdio') {
      const env = mcpServerVariableRecord(server.transport.env ?? []);
      servers.push({
        name: server.name,
        command: server.transport.command,
        args: [...server.transport.args],
        env: Object.entries(env).map(([name, value]) => ({ name, value })),
      });
    } else if (server.transport.type === 'http') {
      if (capabilities && capabilities.http !== true) continue;
      const headers = mcpServerVariableRecord(server.transport.headers ?? []);
      servers.push({
        type: 'http',
        name: server.name,
        url: server.transport.url,
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return servers;
}
