import { HINDSIGHT_SERVICE_DESCRIPTION } from '@memoflow/ai-contracts';
import { externalMemoryDisplayName } from './external-memory-destination';
import { streamableHttpConnectionFactory } from './mcp-memory-connection';
import {
  createMcpMemoryProvider,
  type McpMemoryMapping,
  type McpMemoryProviderHandle,
  type McpMemoryReceiptAdapter,
} from './mcp-memory-provider';

/**
 * Hindsight as the second real external memory service (#1674, M20).
 *
 * Hindsight (github.com/vectorize-io/hindsight, MIT) is an independent
 * implementation, not a Mnemosyne rename: it extracts facts, entities and
 * observations into a Postgres/pgvector store and serves them over an MCP
 * endpoint. Supported connection: Streamable HTTP to one endpoint the user
 * authorized in the host binding, exactly like the first service — no stdio
 * transport, no command execution, no credential in the declaration.
 *
 * The bank is the isolation unit on both sides: the host binds one bank per
 * destination and the mapping carries it as the tool's `bank_id` argument.
 * Hindsight's multi-bank MCP mode — the default on the `/mcp` root endpoint,
 * as opposed to the single-bank `/mcp/{bank_id}/` routes — publishes
 * `bank_id` as an ordinary string parameter, so no host-side special case is
 * needed to keep two banks apart.
 *
 * Tool contract, read from the upstream server source:
 * - `recall(query, …, bank_id)` answers with a JSON document whose `results`
 *   entries carry `id` and `text` — the shape the generic engine already
 *   reads.
 * - `sync_retain(content, context, …, bank_id)` stores the memory and waits
 *   for it; its receipt is `{status: "completed", message, memory_ids: []}`.
 * The asynchronous `retain` variant is deliberately not mapped: it only
 * acknowledges `status: "accepted"`, which cannot confirm that anything was
 * stored.
 */
export const HINDSIGHT_TOOL_MAPPING: McpMemoryMapping = {
  search: {
    tool: 'recall',
    args: { query: '{query}', bank_id: '{bank}' },
  },
  remember: {
    tool: 'sync_retain',
    args: { content: '{text}', bank_id: '{bank}', context: 'memoflow' },
  },
};

/**
 * Hindsight's write receipt differs from the common envelope, so the engine
 * asks this adapter instead of guessing:
 * - `completed` with at least one stored memory id → the write is confirmed;
 * - `error` → the service rejected the write, reported as a failure;
 * - `accepted` (the asynchronous tool), a malformed receipt or a dropped
 *   response → the outcome stays unknown, and the host never retries it.
 */
export const HINDSIGHT_RECEIPT_ADAPTER: McpMemoryReceiptAdapter = {
  confirmWrite: (payload) => {
    if (!isRecord(payload)) return 'unknown';
    const status = typeof payload.status === 'string' ? payload.status : undefined;
    if (status === 'error') return 'failed';
    if (status !== 'completed') return 'unknown';
    const ids = payload.memory_ids;
    if (!Array.isArray(ids) || ids.length === 0) return 'unknown';
    return ids.every((id) => typeof id === 'string' && id.trim().length > 0) ? 'saved' : 'unknown';
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface HindsightMemoryOptions {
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
  /** Stored mapping of the configured destination; falls back to the default. */
  readonly mapping?: McpMemoryMapping;
}

function validatedEndpoint(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Hindsight endpoint must use http or https');
  }
  if (url.username || url.password) {
    throw new Error('Hindsight endpoint must not embed credentials');
  }
  url.hash = '';
  return url;
}

/**
 * Build the provider for one configured Hindsight destination. The engine is
 * the shared declarative one; only the mapping and the receipt reader are
 * Hindsight's.
 */
export function createHindsightMemoryProvider(
  options: HindsightMemoryOptions,
): McpMemoryProviderHandle {
  const endpoint = validatedEndpoint(options.endpoint);
  return createMcpMemoryProvider({
    mapping: options.mapping ?? HINDSIGHT_TOOL_MAPPING,
    bank: options.bank,
    authorized: options.authorized,
    timeoutMs: options.timeoutMs,
    receiptAdapter: HINDSIGHT_RECEIPT_ADAPTER,
    // Origin only: enough for the user to see where a query goes, with no
    // path, query string, bank or credential material.
    destinationLabel: externalMemoryDisplayName(
      endpoint.href,
      undefined,
      HINDSIGHT_SERVICE_DESCRIPTION.displayName,
    ),
    connect: streamableHttpConnectionFactory(endpoint, options.resolveCredential),
  });
}
