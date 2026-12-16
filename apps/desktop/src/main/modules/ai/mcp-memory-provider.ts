import type { MemoryCapabilities, MemoryFailure } from '@memoflow/ai-contracts';
import type { MemoryProviderItem, MemoryProviderPort } from '@memoflow/ai';

/**
 * Declarative MCP memory provider (#1644, M07).
 *
 * One generic engine maps the host memory port onto an external MCP service
 * through a data-only tool mapping. Swapping the service means swapping the
 * mapping (and the connection factory), never this code: no arbitrary script
 * transforms, no command execution, and tool annotations such as
 * `readOnlyHint` never grant or widen capabilities — only the mapping the
 * host configured decides which operations exist.
 *
 * Safety defaults: the provider is closed until the host explicitly
 * authorizes it (unauthorized calls make zero connection attempts), the bank
 * always comes from the host binding and cannot be overridden by callers or
 * models, only the authorized query/limit/text leaves the host, results are
 * size-capped, and an ambiguous write outcome is reported as `unknown`
 * without any retry. Nothing here logs credentials or memory bodies; errors
 * collapse to the port's status vocabulary.
 */

/** Closed placeholder set a mapping template may reference. */
export const MCP_MEMORY_PLACEHOLDERS = ['query', 'limit', 'text', 'itemId', 'bank'] as const;
export type McpMemoryPlaceholder = (typeof MCP_MEMORY_PLACEHOLDERS)[number];

/**
 * One argument value in a tool mapping. A string that is exactly `{name}`
 * substitutes the typed value (so `{limit}` stays a number); placeholders
 * inside a longer string interpolate as text. Numbers and booleans are
 * literal constants chosen by the mapping author.
 */
export type McpMemoryArgTemplate = string | number | boolean;

export interface McpMemoryToolMapping {
  /** Exact MCP tool name; never derived from server advertisements. */
  readonly tool: string;
  readonly args: Readonly<Record<string, McpMemoryArgTemplate>>;
}

/** Declarative operation → tool mapping for one external memory service. */
export interface McpMemoryMapping {
  readonly search?: McpMemoryToolMapping;
  readonly get?: McpMemoryToolMapping;
  readonly remember?: McpMemoryToolMapping;
}

export interface McpMemoryToolInfo {
  readonly name: string;
  /** Advisory only. The provider never reads annotations for authorization. */
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

export interface McpMemoryCallResult {
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}

/**
 * Minimal controlled MCP connection seam. Implementations speak to exactly
 * one host-authorized endpoint; tests inject an in-process fake. The raw
 * write tool is only reachable through this host-side provider and is never
 * published to an Agent.
 */
export interface McpMemoryConnection {
  listTools(signal: AbortSignal): Promise<readonly McpMemoryToolInfo[]>;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<McpMemoryCallResult>;
  close(): Promise<void>;
}

/** Injectable connection factory handed to M04/M11 assembly. */
export type McpMemoryConnectionFactory = (signal: AbortSignal) => Promise<McpMemoryConnection>;

export interface McpMemoryProviderOptions {
  readonly mapping: McpMemoryMapping;
  readonly connect: McpMemoryConnectionFactory;
  /**
   * Host-bound bank/namespace. When set, every mapped operation must carry
   * `{bank}` so a mapping cannot silently read across banks.
   */
  readonly bank?: string;
  /**
   * Explicit host authorization, re-checked on every call so revocation
   * takes effect immediately. Defaults to closed.
   */
  readonly authorized?: boolean | (() => boolean | Promise<boolean>);
  readonly timeoutMs?: number;
  /** Hard cap on accepted result payload characters. */
  readonly maxResultChars?: number;
  /** Human-readable destination shown before a query leaves the host. */
  readonly destinationLabel?: string;
}

export interface McpMemoryProviderHandle {
  readonly provider: MemoryProviderPort;
  /** Destination description for consent UI; contains no credential or query. */
  readonly destination: { readonly kind: 'external-mcp'; readonly label: string };
  dispose(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESULT_CHARS = 64_000;
const PLACEHOLDER_PATTERN = /\{([^{}]+)\}/g;

type Operation = keyof McpMemoryMapping;

function placeholdersIn(template: McpMemoryArgTemplate): string[] {
  if (typeof template !== 'string') return [];
  return [...template.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1]!);
}

function validateMapping(mapping: McpMemoryMapping, bank: string | undefined): void {
  if (!mapping.search && !mapping.get) {
    throw new Error('MCP memory mapping requires a search or get operation');
  }
  const tools = new Map<string, Operation>();
  for (const operation of ['search', 'get', 'remember'] as const) {
    const entry = mapping[operation];
    if (!entry) continue;
    if (!entry.tool.trim()) throw new Error(`MCP memory mapping ${operation} has no tool name`);
    const prior = tools.get(entry.tool);
    if (prior) {
      throw new Error(`MCP memory mapping reuses tool ${entry.tool} for ${prior} and ${operation}`);
    }
    tools.set(entry.tool, operation);
    const used = new Set<string>();
    for (const template of Object.values(entry.args)) {
      for (const name of placeholdersIn(template)) {
        if (!(MCP_MEMORY_PLACEHOLDERS as readonly string[]).includes(name)) {
          throw new Error(`MCP memory mapping ${operation} uses unknown placeholder {${name}}`);
        }
        used.add(name);
      }
    }
    if (bank !== undefined && !used.has('bank')) {
      throw new Error(`MCP memory mapping ${operation} must carry the host-bound {bank}`);
    }
    if (bank === undefined && used.has('bank')) {
      throw new Error(`MCP memory mapping ${operation} references {bank} without a host bank`);
    }
  }
}

function renderArgs(
  entry: McpMemoryToolMapping,
  values: Partial<Record<McpMemoryPlaceholder, string | number>>,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, template] of Object.entries(entry.args)) {
    if (typeof template !== 'string') {
      args[key] = template;
      continue;
    }
    const exact = /^\{([^{}]+)\}$/.exec(template);
    if (exact) {
      const value = values[exact[1] as McpMemoryPlaceholder];
      if (value === undefined) continue; // Optional input (e.g. itemId) stays absent.
      args[key] = value;
      continue;
    }
    args[key] = template.replace(PLACEHOLDER_PATTERN, (_match, name: string) =>
      String(values[name as McpMemoryPlaceholder] ?? ''),
    );
  }
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(result: McpMemoryCallResult, maxResultChars: number): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((part) => part.type === 'text')?.text;
  if (text === undefined) return undefined;
  if (text.length > maxResultChars * 4) return undefined; // Oversized payload: reject, don't parse.
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function itemText(record: Record<string, unknown>): string | undefined {
  for (const key of ['content', 'text', 'memory', 'value']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function itemId(record: Record<string, unknown>, index: number): string {
  for (const key of ['id', 'memory_id', 'key']) {
    const value = record[key];
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number') return String(value);
  }
  return `item-${index + 1}`;
}

/** Normalize common result shapes; anything unrecognized is a failure, not a guess. */
function parseItems(
  payload: unknown,
  limit: number,
  maxChars: number,
): readonly MemoryProviderItem[] | undefined {
  let records: unknown[];
  if (Array.isArray(payload)) {
    records = payload;
  } else if (isRecord(payload)) {
    if (payload.found === false) return [];
    const list = ['results', 'items', 'memories', 'records']
      .map((key) => payload[key])
      .find(Array.isArray);
    if (list) records = list;
    else if (isRecord(payload.memory)) records = [payload.memory];
    else if (itemText(payload) !== undefined) records = [payload];
    else return undefined;
  } else if (typeof payload === 'string' && payload.trim()) {
    records = [{ content: payload }];
  } else {
    return undefined;
  }
  const items: MemoryProviderItem[] = [];
  let budget = Math.max(0, maxChars);
  for (const [index, record] of records.entries()) {
    if (items.length >= limit || budget <= 0) break;
    if (!isRecord(record)) return undefined;
    const text = itemText(record);
    if (text === undefined) return undefined;
    const truncated = text.length > budget;
    items.push({
      id: itemId(record, index),
      text: truncated ? text.slice(0, budget) : text,
      truncated,
    });
    budget -= Math.min(text.length, budget);
  }
  return items;
}

class McpMemoryTimeout extends Error {}

export function createMcpMemoryProvider(
  options: McpMemoryProviderOptions,
): McpMemoryProviderHandle {
  validateMapping(options.mapping, options.bank);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  let connection: Promise<McpMemoryConnection> | undefined;
  let tools: Promise<ReadonlySet<string>> | undefined;
  let generation = 0;
  const revision = () => `mcp-memory:${generation}`;

  async function isAuthorized(): Promise<boolean> {
    const gate = options.authorized ?? false;
    return typeof gate === 'function' ? gate() : gate;
  }

  /** Run with caller cancellation + timeout, distinguishing the two. */
  async function bounded<T>(
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) throw signal.reason ?? new Error('cancelled');
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new McpMemoryTimeout('mcp memory timeout')),
      timeoutMs,
    );
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  function failureFor(error: unknown, signal: AbortSignal): MemoryFailure {
    if (signal.aborted) return { status: 'cancelled' };
    if (error instanceof McpMemoryTimeout) return { status: 'timeout' };
    return { status: 'unavailable' };
  }

  async function ensureTools(signal: AbortSignal): Promise<ReadonlySet<string>> {
    connection ??= options.connect(signal);
    const active = await connection;
    tools ??= bounded(signal, (inner) => active.listTools(inner)).then(
      (listed) => new Set(listed.map((tool) => tool.name)),
    );
    try {
      return await tools;
    } catch (error) {
      // A broken connection must not poison later calls; drop it and let the
      // next authorized call reconnect. Reads are safe to re-attempt later.
      tools = undefined;
      connection = undefined;
      void active.close().catch(() => undefined);
      throw error;
    }
  }

  function capabilities(available: ReadonlySet<string>): MemoryCapabilities | undefined {
    const caps: { search?: true; get?: true; remember?: true } = {};
    if (options.mapping.search && available.has(options.mapping.search.tool)) caps.search = true;
    if (options.mapping.get && available.has(options.mapping.get.tool)) caps.get = true;
    if (options.mapping.remember && available.has(options.mapping.remember.tool)) {
      caps.remember = true;
    }
    return caps.search || caps.get ? caps : undefined;
  }

  async function read(
    operation: 'search' | 'get',
    input: {
      signal: AbortSignal;
      limit: number;
      maxChars: number;
      query?: string;
      itemId?: string;
    },
  ) {
    if (!(await isAuthorized())) return { status: 'unauthorized' } as const;
    const entry = options.mapping[operation];
    if (!entry) return { status: 'unavailable' } as const;
    let available: ReadonlySet<string>;
    try {
      available = await ensureTools(input.signal);
    } catch (error) {
      return failureFor(error, input.signal);
    }
    if (!available.has(entry.tool)) return { status: 'unavailable' } as const;
    const limit = Math.max(1, Math.min(input.limit, 100));
    const args = renderArgs(entry, {
      query: input.query,
      itemId: input.itemId,
      limit,
      bank: options.bank,
    });
    let result: McpMemoryCallResult;
    try {
      const active = await connection!;
      result = await bounded(input.signal, (inner) => active.callTool(entry.tool, args, inner));
    } catch (error) {
      return failureFor(error, input.signal);
    }
    if (result.isError) return { status: 'failed' } as const;
    const items = parseItems(
      payloadOf(result, maxResultChars),
      limit,
      Math.min(input.maxChars, maxResultChars),
    );
    if (!items) return { status: 'failed' } as const;
    return { status: 'ok', revision: revision(), items } as const;
  }

  const provider = {
    async probe(signal: AbortSignal) {
      if (!(await isAuthorized())) return { status: 'unauthorized' };
      try {
        const caps = capabilities(await ensureTools(signal));
        if (!caps) return { status: 'unavailable' };
        return { status: 'ok', capabilities: caps, revision: revision() };
      } catch (error) {
        return failureFor(error, signal);
      }
    },
    ...(options.mapping.search
      ? {
          search: (input: Parameters<NonNullable<MemoryProviderPort['search']>>[0]) =>
            read('search', input),
        }
      : {}),
    ...(options.mapping.get
      ? {
          get: (input: Parameters<NonNullable<MemoryProviderPort['get']>>[0]) => read('get', input),
        }
      : {}),
    async remember(input: Parameters<NonNullable<MemoryProviderPort['remember']>>[0]) {
      if (!(await isAuthorized())) return { status: 'unauthorized' };
      const entry = options.mapping.remember;
      if (!entry) return { status: 'unavailable' };
      if (input.expectedRevision !== revision()) return { status: 'conflict' };
      let available: ReadonlySet<string>;
      try {
        available = await ensureTools(input.signal);
      } catch (error) {
        return failureFor(error, input.signal); // Nothing dispatched yet.
      }
      if (!available.has(entry.tool)) return { status: 'unavailable' };
      const args = renderArgs(entry, { text: input.text, bank: options.bank });
      const active = await connection!;
      let result: McpMemoryCallResult;
      try {
        // Exactly one dispatch. Any transport ambiguity after this point is
        // `unknown`: never retried, never rerouted to another source.
        result = await bounded(input.signal, (inner) => active.callTool(entry.tool, args, inner));
      } catch (error) {
        if (input.signal.aborted) return { status: 'unknown' };
        if (error instanceof McpMemoryTimeout) return { status: 'unknown' };
        return { status: 'unknown' };
      }
      if (result.isError) return { status: 'failed' };
      generation += 1;
      return { status: 'saved', revision: revision() };
    },
  } as MemoryProviderPort;
  if (!options.mapping.remember) delete provider.remember;

  return {
    provider,
    destination: {
      kind: 'external-mcp',
      label: options.destinationLabel ?? 'External MCP memory service',
    },
    async dispose() {
      const active = connection;
      connection = undefined;
      tools = undefined;
      if (active) await (await active.catch(() => undefined))?.close().catch(() => undefined);
    },
  };
}
