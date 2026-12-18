/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/provider-core/src/server/mcpSession.ts
 */
import type { ResolvedMcpServer } from '@memoflow/ai-contracts';

export interface McpProviderSessionTools {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly disabledSkills: ReadonlyArray<string>;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: '',
};
