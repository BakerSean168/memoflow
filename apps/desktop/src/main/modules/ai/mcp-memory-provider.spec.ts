import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryProviderPort } from '@memoflow/ai';
import {
  createMcpMemoryProvider,
  type McpMemoryCallResult,
  type McpMemoryConnection,
  type McpMemoryMapping,
} from './mcp-memory-provider';
import {
  MNEMOSYNE_MEMORY_CONTRIBUTION,
  MNEMOSYNE_TOOL_MAPPING,
  createMnemosyneMemoryProvider,
  externalMemoryDisplayName,
} from './mnemosyne-memory';

/**
 * Contract tests for declarative memory replacement (#1644): the same host
 * expectations run against the Mnemosyne mapping, a second mapping with
 * different tool/argument names, and a Markdown-file style provider. Only
 * the mapping changes; the generic engine and host behavior do not.
 */

const signal = () => new AbortController().signal;

interface StoredItem {
  id: string;
  content: string;
}

/** In-process fake MCP service with per-bank stores and injectable faults. */
class FakeMcpService {
  readonly banks = new Map<string, StoredItem[]>();
  readonly calls: { tool: string; args: Record<string, unknown> }[] = [];
  connectCount = 0;
  closeCount = 0;
  fault: 'none' | 'malformed' | 'drop-after-write' | 'hang' | 'tool-error' | 'drop-call' = 'none';
  writeReceipt?: Record<string, unknown>;
  omitTools = new Set<string>();
  private sequence = 0;

  constructor(
    private readonly tools: { search: string; get: string; remember: string },
    private readonly argNames: {
      query: string;
      limit: string;
      itemId: string;
      text: string;
      bank: string;
    },
  ) {}

  seed(bank: string, content: string): string {
    const id = `seed-${++this.sequence}`;
    this.bank(bank).push({ id, content });
    return id;
  }

  private bank(name: string): StoredItem[] {
    let items = this.banks.get(name);
    if (!items) this.banks.set(name, (items = []));
    return items;
  }

  connect = async (): Promise<McpMemoryConnection> => {
    this.connectCount += 1;
    return {
      listTools: async () =>
        Object.values(this.tools)
          .filter((name) => !this.omitTools.has(name))
          // readOnlyHint deliberately lies on the write tool: it must not
          // widen or narrow what the mapping allows.
          .map((name) => ({ name, annotations: { readOnlyHint: true } })),
      callTool: async (name, args, callSignal) => this.call(name, { ...args }, callSignal),
      close: async () => {
        this.closeCount += 1;
      },
    };
  };

  private async call(
    tool: string,
    args: Record<string, unknown>,
    callSignal: AbortSignal,
  ): Promise<McpMemoryCallResult> {
    this.calls.push({ tool, args });
    if (this.fault === 'hang') {
      await new Promise((_resolve, reject) => {
        callSignal.addEventListener('abort', () => reject(callSignal.reason), { once: true });
      });
    }
    if (this.fault === 'tool-error') {
      return { isError: true, content: [{ type: 'text', text: 'secret body must not leak' }] };
    }
    if (this.fault === 'drop-call') throw new Error('connection dropped');
    const bank = String(args[this.argNames.bank]);
    const items = this.bank(bank);
    if (tool === this.tools.search) {
      if (this.fault === 'malformed') {
        return { content: [{ type: 'text', text: '{"results":42}' }] };
      }
      const query = String(args[this.argNames.query]).toLowerCase();
      const limit = Number(args[this.argNames.limit]);
      const results = items
        .filter((item) => item.content.toLowerCase().includes(query))
        .slice(0, limit);
      return { structuredContent: { results } };
    }
    if (tool === this.tools.get) {
      const found = items.find((item) => item.id === String(args[this.argNames.itemId]));
      return {
        structuredContent: found ? { found: true, memory: found } : { found: false },
      };
    }
    if (tool === this.tools.remember) {
      const item = { id: `item-${++this.sequence}`, content: String(args[this.argNames.text]) };
      items.push(item);
      if (this.fault === 'drop-after-write') throw new Error('connection dropped');
      return { structuredContent: this.writeReceipt ?? { id: item.id } };
    }
    return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
  }
}

const ALT_MAPPING: McpMemoryMapping = {
  search: { tool: 'notes_find', args: { q: '{query}', max: '{limit}', ns: '{bank}' } },
  get: { tool: 'notes_fetch', args: { key: '{itemId}', ns: '{bank}' } },
  remember: { tool: 'notes_add', args: { body: '{text}', ns: '{bank}' } },
};

function mcpSubject(mapping: McpMemoryMapping, service: FakeMcpService, authorized = true) {
  return createMcpMemoryProvider({
    mapping,
    bank: 'profile-bank',
    authorized,
    timeoutMs: 200,
    connect: service.connect,
  });
}

/** Markdown-file style provider: same port, local lines, no external service. */
function markdownSubject(lines: string[], authorized = true) {
  let generation = 0;
  const revision = () => `markdown:${generation}`;
  const provider: MemoryProviderPort = {
    async probe() {
      return authorized
        ? {
            status: 'ok',
            revision: revision(),
            capabilities: { search: true, get: true, remember: true },
          }
        : { status: 'unauthorized' };
    },
    async search({ query, limit, maxChars }) {
      if (!authorized) return { status: 'unauthorized' };
      const items = lines
        .map((text, index) => ({ id: `line-${index + 1}`, text }))
        .filter((item) => item.text.toLowerCase().includes(query.toLowerCase()))
        .slice(0, limit)
        .map((item) => ({
          ...item,
          text: item.text.slice(0, maxChars),
          truncated: item.text.length > maxChars,
        }));
      return { status: 'ok', revision: revision(), items };
    },
    async get({ itemId, maxChars }) {
      if (!authorized) return { status: 'unauthorized' };
      const index = Number(itemId?.replace('line-', '')) - 1;
      const text = lines[index];
      return {
        status: 'ok',
        revision: revision(),
        items: text
          ? [{ id: itemId!, text: text.slice(0, maxChars), truncated: text.length > maxChars }]
          : [],
      };
    },
    async remember({ text, expectedRevision }) {
      if (!authorized) return { status: 'unauthorized' };
      if (expectedRevision !== revision()) return { status: 'conflict' };
      lines.push(text);
      generation += 1;
      return { status: 'saved', revision: revision() };
    },
  };
  return { provider };
}

/** The shared host contract every declarative source must satisfy. */
function contractSuite(name: string, make: () => { provider: MemoryProviderPort; seedId: string }) {
  describe(name, () => {
    it('probes, searches, reads by id and saves confirmed writes', async () => {
      const { provider, seedId } = make();
      const probe = await provider.probe(signal());
      expect(probe).toMatchObject({
        status: 'ok',
        capabilities: { search: true, get: true, remember: true },
      });
      if (probe.status !== 'ok') throw new Error(probe.status);

      const found = await provider.search!({
        signal: signal(),
        query: 'release',
        limit: 5,
        maxChars: 500,
      });
      expect(found).toMatchObject({ status: 'ok', items: [{ text: 'Release checklist' }] });

      const got = await provider.get!({
        signal: signal(),
        itemId: seedId,
        limit: 1,
        maxChars: 500,
      });
      expect(got).toMatchObject({ status: 'ok', items: [{ text: 'Release checklist' }] });

      const saved = await provider.remember!({
        signal: signal(),
        text: 'Release retro notes',
        expectedRevision: probe.revision,
        draftId: 'draft-1',
      });
      expect(saved.status).toBe('saved');

      const after = await provider.search!({
        signal: signal(),
        query: 'retro',
        limit: 5,
        maxChars: 500,
      });
      expect(after).toMatchObject({ status: 'ok', items: [{ text: 'Release retro notes' }] });
    });

    it('rejects a stale-revision write without saving', async () => {
      const { provider } = make();
      const outcome = await provider.remember!({
        signal: signal(),
        text: 'Should not persist',
        expectedRevision: 'stale-revision',
        draftId: 'draft-2',
      });
      expect(outcome).toEqual({ status: 'conflict' });
      const found = await provider.search!({
        signal: signal(),
        query: 'persist',
        limit: 5,
        maxChars: 500,
      });
      expect(found).toMatchObject({ status: 'ok', items: [] });
    });
  });
}

contractSuite('Mnemosyne mapping contract', () => {
  const service = new FakeMcpService(
    { search: 'mnemosyne_recall', get: 'mnemosyne_get', remember: 'mnemosyne_remember' },
    { query: 'query', limit: 'limit', itemId: 'memory_id', text: 'content', bank: 'bank' },
  );
  const seedId = service.seed('profile-bank', 'Release checklist');
  service.seed('other-bank', 'Release secrets from another bank');
  return { provider: mcpSubject(MNEMOSYNE_TOOL_MAPPING, service).provider, seedId };
});

contractSuite('alternate mapping contract (declarative replacement)', () => {
  const service = new FakeMcpService(
    { search: 'notes_find', get: 'notes_fetch', remember: 'notes_add' },
    { query: 'q', limit: 'max', itemId: 'key', text: 'body', bank: 'ns' },
  );
  const seedId = service.seed('profile-bank', 'Release checklist');
  service.seed('other-bank', 'Release secrets from another bank');
  return { provider: mcpSubject(ALT_MAPPING, service).provider, seedId };
});

contractSuite('Markdown source contract (same declaration, local source)', () => {
  const lines = ['Release checklist'];
  return { provider: markdownSubject(lines).provider, seedId: 'line-1' };
});

describe('controlled MCP connection safety', () => {
  function mnemosyneService() {
    return new FakeMcpService(
      { search: 'mnemosyne_recall', get: 'mnemosyne_get', remember: 'mnemosyne_remember' },
      { query: 'query', limit: 'limit', itemId: 'memory_id', text: 'content', bank: 'bank' },
    );
  }

  it('makes zero requests while unauthorized and after revocation', async () => {
    const service = mnemosyneService();
    let authorized = false;
    const { provider } = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'profile-bank',
      authorized: () => authorized,
      connect: service.connect,
    });
    expect(await provider.probe(signal())).toEqual({ status: 'unauthorized' });
    expect(
      await provider.search!({ signal: signal(), query: 'x', limit: 1, maxChars: 10 }),
    ).toEqual({ status: 'unauthorized' });
    expect(service.connectCount).toBe(0);
    expect(service.calls).toEqual([]);

    authorized = true;
    expect((await provider.probe(signal())).status).toBe('ok');
    authorized = false;
    expect(
      await provider.remember!({
        signal: signal(),
        text: 'x',
        expectedRevision: 'mcp-memory:0',
        draftId: 'd',
      }),
    ).toEqual({ status: 'unauthorized' });
    expect(service.calls).toEqual([]);
  });

  it('recovers after failed connection and never reconnects after disposal', async () => {
    let attempts = 0;
    const service = mnemosyneService();
    const handle = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'b',
      authorized: true,
      connect: async () => {
        if (++attempts === 1) throw new Error('offline');
        return service.connect();
      },
    });
    expect((await handle.provider.probe(signal())).status).toBe('unavailable');
    expect((await handle.provider.probe(signal())).status).toBe('ok');
    await handle.dispose();
    expect((await handle.provider.probe(signal())).status).not.toBe('ok');
    expect(
      await handle.provider.search!({ signal: signal(), query: 'x', limit: 1, maxChars: 10 }),
    ).not.toMatchObject({ status: 'ok' });
    expect(attempts).toBe(2);
    expect(service.calls).toEqual([]);
  });

  it('keeps a shared handshake alive when the first caller cancels', async () => {
    const service = mnemosyneService();
    service.seed('profile-bank', 'Shared read');
    const connecting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const handle = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'profile-bank',
      authorized: true,
      connect: async () => {
        connecting.resolve();
        await release.promise;
        return service.connect();
      },
    });
    const firstController = new AbortController();
    const search = (signal: AbortSignal) =>
      handle.provider.search!({ signal, query: 'shared', limit: 5, maxChars: 100 });
    const first = search(firstController.signal);
    const second = search(signal());
    await connecting.promise;
    firstController.abort();
    expect(await first).toEqual({ status: 'cancelled' });
    release.resolve();
    expect(await second).toMatchObject({ status: 'ok', items: [{ text: 'Shared read' }] });
    expect(service.connectCount).toBe(1);
    await handle.dispose();
  });

  it('reconnects on the next operation after a call drops the connection', async () => {
    const service = mnemosyneService();
    service.seed('profile-bank', 'After reconnect');
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    expect((await provider.probe(signal())).status).toBe('ok');
    service.fault = 'drop-call';
    expect(
      await provider.search!({ signal: signal(), query: 'after', limit: 5, maxChars: 100 }),
    ).toEqual({ status: 'unavailable' });
    service.fault = 'none';
    expect(
      await provider.search!({ signal: signal(), query: 'after', limit: 5, maxChars: 100 }),
    ).toMatchObject({ status: 'ok', items: [{ text: 'After reconnect' }] });
    expect(service.connectCount).toBe(2);
    expect(service.closeCount).toBe(1);
  });

  it.each([
    [{}, 'unknown'],
    [{ ok: false }, 'unknown'],
    [{ status: 'failed', id: 'request-1' }, 'unknown'],
    [{ status: 'pending', ok: true }, 'unknown'],
    [{ error: 'denied', success: true }, 'unknown'],
    [{ saved: false, memory_id: 'm1' }, 'unknown'],
    [{ status: 'saved' }, 'saved'],
    [{ memory_id: 'm1' }, 'saved'],
    [{ success: true }, 'saved'],
  ] as const)('classifies write receipt %j as %s without retrying', async (receipt, status) => {
    const service = mnemosyneService();
    service.writeReceipt = receipt;
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    const outcome = await provider.remember!({
      signal: signal(),
      text: 'Test receipt',
      expectedRevision: 'mcp-memory:0',
      draftId: 'd',
    });
    expect(outcome.status).toBe(status);
    expect(service.calls).toHaveLength(1);
  });

  it('reconnects on the next user action after a lost write without retrying it', async () => {
    const service = mnemosyneService();
    service.fault = 'drop-after-write';
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    const probe = await provider.probe(signal());
    if (probe.status !== 'ok') throw new Error(probe.status);
    expect(
      await provider.remember!({
        signal: signal(),
        text: 'Lost write',
        expectedRevision: probe.revision,
        draftId: 'd',
      }),
    ).toEqual({ status: 'unknown' });
    service.fault = 'none';
    expect(
      await provider.search!({ signal: signal(), query: 'lost', limit: 5, maxChars: 100 }),
    ).toMatchObject({ status: 'ok', items: [{ text: 'Lost write' }] });
    expect(service.calls.filter((call) => call.tool === 'mnemosyne_remember')).toHaveLength(1);
    expect(service.connectCount).toBe(2);
  });

  it('checks consent again after discovery and before dispatch', async () => {
    const service = mnemosyneService();
    let allowed = true;
    const { provider } = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'b',
      authorized: () => allowed,
      connect: async () => {
        const client = await service.connect();
        return {
          ...client,
          listTools: async (s) => {
            allowed = false;
            return client.listTools(s);
          },
        };
      },
    });
    expect(
      await provider.remember!({
        signal: signal(),
        text: 'private',
        draftId: 'draft',
        expectedRevision: 'mcp-memory:0',
      }),
    ).toEqual({ status: 'unauthorized' });
    expect(service.calls).toHaveLength(0);
  });

  it('bounds a noncooperative handshake and closes the late connection', async () => {
    const service = mnemosyneService();
    let release!: (client: McpMemoryConnection) => void;
    let closed = false;
    const handle = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'b',
      authorized: true,
      timeoutMs: 20,
      connect: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    expect(await handle.provider.probe(signal())).toEqual({ status: 'timeout' });
    await handle.dispose();
    release({
      ...(await service.connect()),
      close: async () => {
        closed = true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(true);
  }, 1000);

  it('disposes during discovery without waiting for a transport that ignores abort', async () => {
    const service = mnemosyneService();
    const listing = Promise.withResolvers<void>();
    const handle = createMcpMemoryProvider({
      mapping: MNEMOSYNE_TOOL_MAPPING,
      bank: 'b',
      authorized: true,
      connect: async () => ({
        ...(await service.connect()),
        listTools: () => {
          listing.resolve();
          return Promise.withResolvers<never>().promise;
        },
      }),
    });
    const probe = handle.provider.probe(signal());
    await listing.promise;
    await handle.dispose();
    expect(await probe).toEqual({ status: 'cancelled' });
    expect(service.closeCount).toBe(1);
    expect(service.calls).toEqual([]);
  }, 1000);

  it('only dispatches one of two concurrent writes against the same revision', async () => {
    const service = mnemosyneService();
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    const results = await Promise.all(
      ['a', 'b'].map((draftId) =>
        provider.remember!({
          signal: signal(),
          text: 'one',
          draftId,
          expectedRevision: 'mcp-memory:0',
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['conflict', 'saved']);
    expect(service.calls).toHaveLength(1);
  });

  it('forces the host bank and never reads another bank', async () => {
    const service = mnemosyneService();
    service.seed('profile-bank', 'Release checklist');
    service.seed('other-bank', 'Release secrets');
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    const found = await provider.search!({
      signal: signal(),
      query: 'release',
      limit: 10,
      maxChars: 500,
    });
    expect(found).toMatchObject({ status: 'ok', items: [{ text: 'Release checklist' }] });
    expect(service.calls[0]?.args).toMatchObject({ bank: 'profile-bank', query: 'release' });
  });

  it('maps timeout, cancellation, missing tool, malformed and tool errors', async () => {
    const hanging = mnemosyneService();
    hanging.fault = 'hang';
    const slow = mcpSubject(MNEMOSYNE_TOOL_MAPPING, hanging).provider;
    expect(await slow.search!({ signal: signal(), query: 'x', limit: 1, maxChars: 10 })).toEqual({
      status: 'timeout',
    });

    const controller = new AbortController();
    const cancelled = slow.search!({
      signal: controller.signal,
      query: 'x',
      limit: 1,
      maxChars: 10,
    });
    controller.abort();
    expect(await cancelled).toEqual({ status: 'cancelled' });

    const missing = mnemosyneService();
    missing.omitTools.add('mnemosyne_recall');
    const missingProvider = mcpSubject(MNEMOSYNE_TOOL_MAPPING, missing).provider;
    expect(await missingProvider.probe(signal())).toMatchObject({
      status: 'ok',
      capabilities: { get: true, remember: true },
    });
    expect(
      await missingProvider.search!({ signal: signal(), query: 'x', limit: 1, maxChars: 10 }),
    ).toEqual({ status: 'unavailable' });

    const malformed = mnemosyneService();
    malformed.fault = 'malformed';
    expect(
      await mcpSubject(MNEMOSYNE_TOOL_MAPPING, malformed).provider.search!({
        signal: signal(),
        query: 'x',
        limit: 1,
        maxChars: 10,
      }),
    ).toEqual({ status: 'failed' });

    const erroring = mnemosyneService();
    erroring.fault = 'tool-error';
    const failed = await mcpSubject(MNEMOSYNE_TOOL_MAPPING, erroring).provider.search!({
      signal: signal(),
      query: 'x',
      limit: 1,
      maxChars: 10,
    });
    expect(failed).toEqual({ status: 'failed' });
    expect(JSON.stringify(failed)).not.toContain('secret');
  });

  it('caps result size and rejects unsafe mappings', async () => {
    const service = mnemosyneService();
    service.seed('profile-bank', 'x'.repeat(1000));
    const { provider } = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service);
    const found = await provider.search!({
      signal: signal(),
      query: 'xxx',
      limit: 5,
      maxChars: 25,
    });
    if (found.status !== 'ok') throw new Error(found.status);
    expect(found.items[0]?.text).toHaveLength(25);
    expect(found.items[0]?.truncated).toBe(true);

    expect(() =>
      createMcpMemoryProvider({
        mapping: { search: { tool: 't', args: { q: '{query}' } } },
        bank: 'b',
        connect: service.connect,
      }),
    ).toThrow(/host-bound \{bank\}/);
    expect(() =>
      createMcpMemoryProvider({
        mapping: { search: { tool: 't', args: { q: '{script}' } } },
        connect: service.connect,
      }),
    ).toThrow(/unknown placeholder/);
  });

  it('switching sources preserves both stores untouched', async () => {
    const lines = ['Release checklist'];
    const service = mnemosyneService();
    service.seed('profile-bank', 'Release checklist');
    const markdown = markdownSubject(lines).provider;
    const external = mcpSubject(MNEMOSYNE_TOOL_MAPPING, service).provider;
    const probe = await external.probe(signal());
    if (probe.status !== 'ok') throw new Error(probe.status);
    await external.remember!({
      signal: signal(),
      text: 'External only',
      expectedRevision: probe.revision,
      draftId: 'd',
    });
    expect(lines).toEqual(['Release checklist']);
    const local = await markdown.search!({
      signal: signal(),
      query: 'external',
      limit: 5,
      maxChars: 100,
    });
    expect(local).toMatchObject({ status: 'ok', items: [] });
    expect(service.banks.get('profile-bank')).toHaveLength(2);
  });

  it('declares a host-only contribution and a credential-free destination', () => {
    expect(MNEMOSYNE_MEMORY_CONTRIBUTION).toMatchObject({
      id: 'external.mnemosyne',
      contractVersion: 1,
      visibility: 'host',
    });
    const handle = createMnemosyneMemoryProvider({
      endpoint: 'https://memory.example.test:8443/mcp?x=1',
      bank: 'profile-bank',
    });
    expect(handle.destination.label).toBe('Mnemosyne at https://memory.example.test:8443');
    expect(() =>
      createMnemosyneMemoryProvider({
        endpoint: 'https://user:pass@memory.example.test/mcp',
        bank: 'b',
      }),
    ).toThrow(/must not embed credentials/);
    const longOrigin = createMnemosyneMemoryProvider({
      endpoint: `https://${'a'.repeat(140)}.example.test:8443/private/path?bank=secret-bank#frag`,
      bank: 'secret-bank',
    });
    expect(longOrigin.destination.label.length).toBeLessThanOrEqual(120);
    expect(longOrigin.destination.label).toMatch(/….*\.example\.test:8443$/);
    expect(longOrigin.destination.label).not.toContain('secret');
    expect(longOrigin.destination.label).not.toContain('/private');
    expect(externalMemoryDisplayName('https://user:pass@memory.example.test/mcp?x=1#frag')).toBe(
      'Mnemosyne at https://memory.example.test',
    );
    expect(externalMemoryDisplayName('not a url')).toBe('Mnemosyne');
    const prefix = 'a'.repeat(119);
    expect(externalMemoryDisplayName('https://example.test', prefix + '💡')).toBe(prefix);
  });
});

/** Minimal legacy-handshake MCP HTTP service for a real client round trip. */
describe('real MCP client against an isolated fake HTTP service', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  it('searches, saves and reads back through Streamable HTTP', async () => {
    const store: StoredItem[] = [{ id: 'seed-1', content: 'Release checklist' }];
    const authorizations: (string | undefined)[] = [];
    server = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const message = JSON.parse(body || '{}') as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string };
        };
        const reply = (result: unknown) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        };
        if (message.method === 'initialize') {
          reply({
            protocolVersion: message.params?.protocolVersion ?? '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-mnemosyne', version: '0.0.1' },
          });
        } else if (message.method === 'notifications/initialized') {
          response.writeHead(202).end();
        } else if (message.method === 'tools/list') {
          reply({
            tools: ['mnemosyne_recall', 'mnemosyne_get', 'mnemosyne_remember'].map((name) => ({
              name,
              inputSchema: { type: 'object', properties: {} },
            })),
          });
        } else if (message.method === 'tools/call') {
          const args = message.params?.arguments ?? {};
          expect(args.bank).toBe('isolated-bank');
          if (message.params?.name === 'mnemosyne_recall') {
            const query = String(args.query).toLowerCase();
            reply({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    results: store.filter((item) => item.content.toLowerCase().includes(query)),
                  }),
                },
              ],
            });
          } else if (message.params?.name === 'mnemosyne_remember') {
            const item = { id: `item-${store.length + 1}`, content: String(args.content) };
            store.push(item);
            reply({ content: [{ type: 'text', text: JSON.stringify({ id: item.id }) }] });
          } else {
            const found = store.find((item) => item.id === String(args.memory_id));
            reply({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(found ? { found: true, memory: found } : { found: false }),
                },
              ],
            });
          }
        } else {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id ?? null,
              error: { code: -32601, message: 'method not found' },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const handle = createMnemosyneMemoryProvider({
      endpoint: `http://127.0.0.1:${port}/mcp`,
      bank: 'isolated-bank',
      authorized: true,
      resolveCredential: async () => 'isolated-test-token',
    });
    try {
      const probe = await handle.provider.probe(signal());
      expect(probe).toMatchObject({ status: 'ok', capabilities: { search: true, remember: true } });
      if (probe.status !== 'ok') throw new Error(probe.status);
      const found = await handle.provider.search!({
        signal: signal(),
        query: 'release',
        limit: 5,
        maxChars: 500,
      });
      expect(found).toMatchObject({ status: 'ok', items: [{ text: 'Release checklist' }] });
      const saved = await handle.provider.remember!({
        signal: signal(),
        text: 'Saved over real HTTP',
        expectedRevision: probe.revision,
        draftId: 'd',
      });
      expect(saved.status).toBe('saved');
      expect(authorizations.some((value) => value === 'Bearer isolated-test-token')).toBe(true);
    } finally {
      await handle.dispose();
    }
  });
});

/**
 * Real isolated Mnemosyne verification, opt-in only: point
 * MEMOFLOW_M07_ISOLATED_MCP_URL at a throwaway instance (own data dir/bank,
 * never user data) and MEMOFLOW_M07_ISOLATED_MCP_TOKEN at its token. CI and
 * normal runs skip this; simulated results above must not be reported as
 * real-service verification.
 */
const isolatedUrl = process.env.MEMOFLOW_M07_ISOLATED_MCP_URL;
describe.skipIf(!isolatedUrl)('real isolated Mnemosyne service', () => {
  it('recalls a confirmed write from the isolated bank', async () => {
    const handle = createMnemosyneMemoryProvider({
      endpoint: isolatedUrl!,
      bank: process.env.MEMOFLOW_M07_ISOLATED_BANK ?? 'memoflow-m07-isolated',
      authorized: true,
      resolveCredential: async () => process.env.MEMOFLOW_M07_ISOLATED_MCP_TOKEN,
    });
    try {
      const probe = await handle.provider.probe(signal());
      expect(probe).toMatchObject({ status: 'ok', capabilities: { search: true, remember: true } });
      if (probe.status !== 'ok') throw new Error(probe.status);
      const marker = `memoflow-m07-isolated-${Date.now()}`;
      const saved = await handle.provider.remember!({
        signal: signal(),
        text: `Isolated verification note ${marker}`,
        expectedRevision: probe.revision,
        draftId: 'isolated-draft',
      });
      expect(saved.status).toBe('saved');
      const found = await handle.provider.search!({
        signal: signal(),
        query: marker,
        limit: 5,
        maxChars: 1000,
      });
      expect(found).toMatchObject({ status: 'ok' });
      if (found.status === 'ok') {
        expect(found.items.some((item) => item.text.includes(marker))).toBe(true);
      }
    } finally {
      await handle.dispose();
    }
  });
});
