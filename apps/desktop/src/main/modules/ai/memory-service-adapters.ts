import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import {
  MNEMOSYNE_SERVICE_DESCRIPTION,
  type MemoryServiceCapabilities,
  type MemoryServiceDescription,
  type MemoryServiceProbe,
  type MemoryServiceProbeGap,
} from '@memoflow/ai-contracts';
import { createMnemosyneMemoryProvider } from './mnemosyne-memory';
import type {
  McpMemoryConnection,
  McpMemoryConnectionFactory,
  McpMemoryMapping,
  McpMemoryProviderHandle,
} from './mcp-memory-provider';

/**
 * Supported external MCP memory service adapters (#1673, M19).
 *
 * The host ships a small declarative registry of descriptions. Mnemosyne is
 * the first entry; M20 registers a second one through the same shape. Nothing
 * in settings, IPC or assembly branches on a provider id — the UI renders
 * whatever descriptions the host lists and the engine consumes the mapping.
 *
 * A description is data only: no script, no command, no executable path. The
 * transport is always Streamable HTTP to one user-authorized endpoint.
 */

/** Protocol-level tool mapping shape matches the public DTO structurally. */
function toMcpMapping(description: MemoryServiceDescription): McpMemoryMapping {
  const map = description.toolMap;
  return {
    ...(map.search ? { search: { tool: map.search.tool, args: { ...map.search.args } } } : {}),
    ...(map.get ? { get: { tool: map.get.tool, args: { ...map.get.args } } } : {}),
    ...(map.remember
      ? { remember: { tool: map.remember.tool, args: { ...map.remember.args } } }
      : {}),
  };
}

export interface MemoryServiceAdapter {
  readonly description: MemoryServiceDescription;
  /** Build the connection factory for one endpoint; credential resolved per call. */
  readonly createProvider: (options: {
    readonly endpoint: string;
    readonly bank: string;
    readonly authorized: () => boolean;
    readonly resolveCredential?: () => Promise<string | undefined>;
    readonly timeoutMs?: number;
  }) => McpMemoryProviderHandle;
}

/** Mnemosyne adapter, reusing the M07 module unchanged. */
const MNEMOSYNE_ADAPTER: MemoryServiceAdapter = {
  description: MNEMOSYNE_SERVICE_DESCRIPTION,
  createProvider: (options) =>
    createMnemosyneMemoryProvider({
      endpoint: options.endpoint,
      bank: options.bank,
      authorized: options.authorized,
      resolveCredential: options.resolveCredential,
      timeoutMs: options.timeoutMs,
    }),
};

/** Host-shipped registry. A second service is appended here by M20. */
export const MEMORY_SERVICE_ADAPTERS: readonly MemoryServiceAdapter[] = [MNEMOSYNE_ADAPTER];

export function findMemoryServiceAdapter(serviceId: string): MemoryServiceAdapter | undefined {
  return MEMORY_SERVICE_ADAPTERS.find((adapter) => adapter.description.serviceId === serviceId);
}

export interface MemoryServiceProbeOptions {
  readonly endpoint: string;
  readonly description: MemoryServiceDescription;
  readonly resolveCredential?: () => Promise<string | undefined>;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  /** Injectable connection factory for tests; defaults to Streamable HTTP. */
  readonly connect?: McpMemoryConnectionFactory;
}

class ProbeTimeout extends Error {}

/** Endpoint label shown to the user: scheme + host + optional port, no path. */
export function memoryServiceEndpointLabel(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

/** Default Streamable HTTP transport; mirrors `connectMnemosyne` without provider state. */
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
  const client = new Client({ name: 'memoflow-memory-verify', version: '1.0.0' });
  await client.connect(transport);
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

/** Which mapped capabilities are missing from the advertised tool list. */
export function missingMemoryCapabilities(
  description: MemoryServiceDescription,
  toolNames: ReadonlySet<string>,
): MemoryServiceProbeGap[] {
  const gaps: MemoryServiceProbeGap[] = [];
  const map = description.toolMap;
  for (const operation of ['search', 'get', 'remember'] as const) {
    const entry = map[operation];
    if (entry && !toolNames.has(entry.tool)) gaps.push(operation);
  }
  return gaps;
}

/** Confirmed capabilities of a verified service (at least one read side). */
export function advertisedMemoryCapabilities(
  description: MemoryServiceDescription,
  toolNames: ReadonlySet<string>,
): MemoryServiceCapabilities | undefined {
  const capabilities: { search?: true; get?: true; remember?: true } = {};
  const map = description.toolMap;
  if (map.search && toolNames.has(map.search.tool)) capabilities.search = true;
  if (map.get && toolNames.has(map.get.tool)) capabilities.get = true;
  if (map.remember && toolNames.has(map.remember.tool)) capabilities.remember = true;
  if (!capabilities.search && !capabilities.get) return undefined;
  return capabilities as MemoryServiceCapabilities;
}

function isUnauthorizedError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof UnauthorizedError) return true;
    if (current instanceof SdkHttpError) {
      const status = current.status;
      if (status === 401 || status === 403) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Verify connection: handshake + tools/list only. This never calls a memory
 * tool, never sends a query, a chat message or a memory body. The caller must
 * have confirmed the destination first; a success still needs an explicit
 * bind before any Agent can read or write.
 */
export async function probeMemoryService(
  options: MemoryServiceProbeOptions,
): Promise<MemoryServiceProbe> {
  if (options.signal.aborted) return { status: 'failed', reason: 'cancelled' };
  let endpoint: URL;
  try {
    endpoint = new URL(options.endpoint);
    if (
      (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') ||
      endpoint.username ||
      endpoint.password
    ) {
      throw new Error('invalid endpoint');
    }
  } catch {
    return { status: 'failed', reason: 'unreachable' };
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new ProbeTimeout('probe timeout')), timeoutMs);
  const connect: McpMemoryConnectionFactory =
    options.connect ??
    ((signal) => connectStreamableHttp(endpoint, options.resolveCredential, signal));
  let connection: McpMemoryConnection | undefined;
  try {
    connection = await connect(controller.signal);
    const tools = await connection.listTools(controller.signal);
    if (controller.signal.aborted) {
      return {
        status: 'failed',
        reason: options.signal.aborted ? 'cancelled' : 'timeout',
      };
    }
    const names = new Set(tools.map((tool) => tool.name));
    const capabilities = advertisedMemoryCapabilities(options.description, names);
    if (!capabilities) {
      return {
        status: 'failed',
        reason: 'invalid_mapping',
        missingCapabilities: missingMemoryCapabilities(options.description, names),
      };
    }
    const gaps = missingMemoryCapabilities(options.description, names);
    if (gaps.length > 0) {
      return { status: 'failed', reason: 'tool_missing', missingCapabilities: gaps };
    }
    return {
      status: 'ok',
      capabilities,
      tools: [...names].slice(0, 200),
      destinationLabel: memoryServiceEndpointLabel(options.endpoint),
      verifiedAt: Date.now(),
    };
  } catch (error) {
    if (options.signal.aborted) return { status: 'failed', reason: 'cancelled' };
    if (controller.signal.aborted) return { status: 'failed', reason: 'timeout' };
    if (isUnauthorizedError(error)) return { status: 'failed', reason: 'unauthorized' };
    return { status: 'failed', reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
    await connection?.close().catch(() => undefined);
  }
}

/** Descriptive mapping convenience for callers that only hold a description. */
export function mappingOf(description: MemoryServiceDescription): McpMemoryMapping {
  return toMcpMapping(description);
}
