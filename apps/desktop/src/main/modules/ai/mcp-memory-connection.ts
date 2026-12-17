import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type {
  McpMemoryConnection,
  McpMemoryConnectionFactory,
} from './mcp-memory-provider';

/**
 * The one controlled MCP connection seam (#1673, M19; #1674, M20).
 *
 * Every external memory service the host supports speaks Streamable HTTP to
 * one user-authorized endpoint, so the transport lives here once instead of
 * once per service. The client is the official MCP SDK
 * (`@modelcontextprotocol/client`, Apache-2.0, pure JavaScript), so a new
 * service needs a mapping and a receipt adapter — not a second transport.
 *
 * Redirects are refused: a redirect could silently move a query to another
 * destination than the one the user confirmed.
 */
export async function connectStreamableHttp(
  endpoint: URL,
  resolveCredential: (() => Promise<string | undefined>) | undefined,
  signal: AbortSignal,
): Promise<McpMemoryConnection> {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { redirect: 'error', signal },
    ...(resolveCredential
      ? { authProvider: { token: async () => (await resolveCredential()) ?? undefined } }
      : {}),
  });
  const client = new Client({ name: 'memoflow-memory', version: '1.0.0' });
  try {
    await client.connect(transport, { signal });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return {
    async listTools(listSignal) {
      const { tools } = await client.listTools(undefined, { signal: listSignal });
      return tools.map((tool) => ({ name: tool.name, annotations: tool.annotations }));
    },
    async callTool(name, args, callSignal) {
      const result = await client.callTool(
        { name, arguments: { ...args } },
        { signal: callSignal },
      );
      return {
        isError: result.isError,
        structuredContent: result.structuredContent,
        content: (result.content ?? []).flatMap((part) =>
          part.type === 'text' ? [{ type: 'text', text: part.text }] : [],
        ),
      };
    },
    close: () => client.close(),
  };
}

/** Connection factory over one endpoint; the credential is resolved per call. */
export function streamableHttpConnectionFactory(
  endpoint: URL,
  resolveCredential: (() => Promise<string | undefined>) | undefined,
): McpMemoryConnectionFactory {
  return (signal) => connectStreamableHttp(endpoint, resolveCredential, signal);
}
