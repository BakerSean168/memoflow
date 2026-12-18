// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';

/**
 * Port of T3 `packages/provider-pi/src/server/mcpInjection.ts`, reduced to the
 * MemoFlow bridge.
 *
 * Pi accepts one HTTP MCP server per session through its built-in `mcp`
 * extension. MemoFlow injects only its single authenticated LocalToolBridge
 * endpoint with a per-session name; no second tool proxy or business endpoint
 * is created.
 */
export interface PiMcpInjection {
  args: string[];
  env: Record<string, string>;
}

export function piMcpInjection(mcp?: { url: string; token: string }): PiMcpInjection {
  if (!mcp) return { args: [], env: {} };
  return {
    args: ['--extension', 'builtin:mcp'],
    env: {
      MEMOFLOW_PI_MCP_NAME: `memoflow_${randomUUID().replace(/-/g, '')}`,
      MEMOFLOW_PI_MCP_URL: mcp.url,
      MEMOFLOW_PI_MCP_TOKEN: mcp.token,
    },
  };
}
