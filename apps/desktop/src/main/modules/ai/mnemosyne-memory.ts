import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { PluginMemoryContribution } from '@memoflow/plugin-contracts';
import {
  createMcpMemoryProvider,
  type McpMemoryConnection,
  type McpMemoryMapping,
  type McpMemoryProviderHandle,
} from './mcp-memory-provider';

/**
 * Mnemosyne as the first external memory source (#1644, M07).
 *
 * Supported connection: Streamable HTTP MCP only, to one endpoint the user
 * explicitly authorized in the host binding. There is deliberately no stdio
 * transport and no way for a manifest to name an executable command. The
 * credential is a host-side reference resolved at request time through
 * `resolveCredential`; it never enters the declaration, mapping, logs or
 * receipts. Prerequisites: a reachable Mnemosyne MCP server (streamable-http)
 * exposing `mnemosyne_recall` / `mnemosyne_get` / `mnemosyne_remember`, and a
 * host binding that supplies endpoint, bank and authorization. The client is
 * `@modelcontextprotocol/client` 2.3.1 (Apache-2.0, pure JavaScript, no
 * native binary), so Windows distribution needs no extra packaging step.
 *
 * Tool schemas verified against a live server's `tools/list` on 2026-12-17:
 * recall takes `query`/`limit`, get takes `memory_id`, remember takes
 * `content`; all accept the host-bound `bank`.
 */

/** Declarative contribution; inert until M04 resolves it host-side. */
export const MNEMOSYNE_MEMORY_CONTRIBUTION: PluginMemoryContribution = {
  id: 'external.mnemosyne',
  contractVersion: 1,
  displayName: 'Mnemosyne',
  description: 'External Mnemosyne memory service connected over controlled MCP.',
  visibility: 'host',
  operations: {
    search: { export: 'plugin.mnemosyne.memory.search' },
    get: { export: 'plugin.mnemosyne.memory.get' },
    remember: { export: 'plugin.mnemosyne.memory.remember' },
  },
};

/** Data-only mapping; replacing the service replaces this object, not code. */
export const MNEMOSYNE_TOOL_MAPPING: McpMemoryMapping = {
  search: {
    tool: 'mnemosyne_recall',
    args: { query: '{query}', limit: '{limit}', bank: '{bank}' },
  },
  get: {
    tool: 'mnemosyne_get',
    args: { memory_id: '{itemId}', bank: '{bank}' },
  },
  remember: {
    tool: 'mnemosyne_remember',
    args: { content: '{text}', bank: '{bank}', source: 'memoflow', scope: 'global' },
  },
};

const MAX_DISPLAY_NAME = 120;

/** Only the origin belongs in consent UI. Preserve the domain suffix and port. */
export function externalMemoryDisplayName(endpoint: string, configuredName?: string): string {
  const name = configuredName?.trim();
  if (name) {
    const bounded = name
      .slice(0, MAX_DISPLAY_NAME)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd();
    if (bounded) return bounded;
  }
  const service = MNEMOSYNE_MEMORY_CONTRIBUTION.displayName;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return service;
    const prefix = `${service} at ${url.protocol}//`;
    const available = MAX_DISPLAY_NAME - prefix.length;
    return prefix + (url.host.length > available ? '…' + url.host.slice(1 - available) : url.host);
  } catch {
    return service;
  }
}

export interface MnemosyneMemoryOptions {
  /** User-authorized MCP endpoint. Credentials must not be embedded in the URL. */
  readonly endpoint: string;
  /** Bank resolved from the host binding; callers and models cannot override it. */
  readonly bank: string;
  /** Explicit authorization gate; defaults to closed (zero requests). */
  readonly authorized?: boolean | (() => boolean | Promise<boolean>);
  /**
   * Credential reference: resolves the bearer token at request time from the
   * host credential store. The value is never stored in this module.
   */
  readonly resolveCredential?: () => Promise<string | undefined>;
  readonly timeoutMs?: number;
  readonly mapping?: McpMemoryMapping;
}

function validatedEndpoint(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Mnemosyne endpoint must use http or https');
  }
  if (url.username || url.password) {
    throw new Error('Mnemosyne endpoint must not embed credentials');
  }
  url.hash = '';
  return url;
}

async function connectMnemosyne(
  signal: AbortSignal,
  endpoint: URL,
  resolveCredential: MnemosyneMemoryOptions['resolveCredential'],
): Promise<McpMemoryConnection> {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    // Redirects could silently move the query to another destination.
    requestInit: { redirect: 'error' },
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
    async listTools(signal) {
      const { tools } = await client.listTools(undefined, { signal });
      return tools.map((tool) => ({ name: tool.name, annotations: tool.annotations }));
    },
    async callTool(name, args, signal) {
      const result = await client.callTool({ name, arguments: { ...args } }, { signal });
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

export function createMnemosyneMemoryProvider(
  options: MnemosyneMemoryOptions,
): McpMemoryProviderHandle {
  const endpoint = validatedEndpoint(options.endpoint);
  return createMcpMemoryProvider({
    mapping: options.mapping ?? MNEMOSYNE_TOOL_MAPPING,
    bank: options.bank,
    authorized: options.authorized,
    timeoutMs: options.timeoutMs,
    // Origin only: enough for the user to see where a query goes, with no
    // path, query string, bank or credential material.
    destinationLabel: externalMemoryDisplayName(endpoint.href),
    connect: (signal) => connectMnemosyne(signal, endpoint, options.resolveCredential),
  });
}

/**
 * Sample contribution package for M04/M11 assembly: declaration plus the
 * provider factory. Assembly owns binding storage and authorization; this
 * package grants nothing by itself.
 */
export const MNEMOSYNE_MEMORY_PACKAGE = {
  contribution: MNEMOSYNE_MEMORY_CONTRIBUTION,
  mapping: MNEMOSYNE_TOOL_MAPPING,
  createProvider: createMnemosyneMemoryProvider,
} as const;
