// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type * as schema from '@agentclientprotocol/sdk';
import { LocalAgentError } from '../../../shared/local-agent-error';
import type { McpProviderSessionTools } from '../mcp/mcp-session';
import { acpMcpServersFromSessionTools } from '../mcp/session-injection';

export function acpMcpServers(
  input: { url: string; token: string } | undefined,
  capabilities: schema.McpCapabilities | undefined,
  sessionTools?: McpProviderSessionTools,
): schema.McpServer[] {
  const servers: schema.McpServer[] = [];
  if (input) {
    if (capabilities?.http !== true) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    servers.push({
      type: 'http',
      name: 'memoflow',
      url: input.url,
      headers: [{ name: 'Authorization', value: `Bearer ${input.token}` }],
    });
  }
  servers.push(...acpMcpServersFromSessionTools(sessionTools, capabilities));
  return servers;
}
