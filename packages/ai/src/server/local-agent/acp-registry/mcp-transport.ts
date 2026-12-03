import type * as schema from '@agentclientprotocol/sdk';
import { LocalAgentError } from '../../../shared/local-agent-error';

/**
 * Port of T3 `provider-acp-registry/src/server/mcpTransport.ts`.
 *
 * MemoFlow exposes exactly one MCP server (the existing LocalToolBridge), so the
 * only transport worth selecting is HTTP with the per-turn Bearer token. A
 * stdio-only Agent needs a forwarding shim that preserves authorization and
 * revocation; until that shim exists the provider is unavailable rather than
 * silently running without business tools.
 */
export function acpMcpServers(
  input: { url: string; token: string } | undefined,
  capabilities: schema.McpCapabilities | undefined,
): schema.McpServer[] {
  if (!input) return [];
  if (capabilities?.http !== true) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return [
    {
      type: 'http',
      name: 'memoflow',
      url: input.url,
      headers: [{ name: 'Authorization', value: `Bearer ${input.token}` }],
    },
  ];
}
