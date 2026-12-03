import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginManifestSchema } from '@memoflow/plugin-contracts';
import { registerContextTools } from './plugin-mcp-aggregation';

type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

function fakeServer() {
  const tools = new Map<string, Handler>();
  return {
    tools,
    registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
      tools.set(name, handler);
    }),
  };
}

describe('single MCP context aggregation', () => {
  it('registers federated context_search/context_get on the one server and scopes datasets', async () => {
    const server = fakeServer();
    const service = {
      search: vi.fn(async (_query: string, filter: { datasetId: string }) => [
        { path: 'a.md', datasetId: filter.datasetId },
      ]),
      get: vi.fn(async () => ({ datasetId: 'd1', content: 'x' })),
    };
    const authorize = vi.fn(async () => {});
    registerContextTools(server as never, { authorize } as never, service as never, () => [
      'd1',
      'd2',
    ]);
    expect([...server.tools.keys()]).toEqual(['context_search', 'context_get']);

    const search = server.tools.get('context_search')!;
    await expect(search({ query: 'body', limit: 5 })).resolves.toBeTruthy();
    expect(service.search).toHaveBeenCalledTimes(2);

    service.search.mockClear();
    await expect(search({ query: 'body', datasetId: 'other', limit: 5 })).rejects.toThrow(
      'NOT_AUTHORIZED',
    );
    expect(service.search).not.toHaveBeenCalled();

    service.get.mockResolvedValueOnce({ datasetId: 'other', content: 'x' });
    await expect(server.tools.get('context_get')!({ path: 'a.md' })).rejects.toThrow(
      'NOT_AUTHORIZED',
    );
  });

  it('exposes a registered plugin tool on the same server under its MCP name', async () => {
    const { z } = await import('zod');
    const { PluginToolRegistry } = await import('./plugin-tool-registry');
    const manifest = PluginManifestSchema.parse({
      manifestVersion: 1,
      id: 'demo.body',
      version: '1.0.0',
      publisher: { id: 'demo' },
      engines: { memoflowPluginApi: '^1.0.0' },
      platforms: ['desktop'],
      artifacts: ['ui/index.html', 'context/schema.json'],
      ui: { entry: 'ui/index.html', bridge: 1 },
      capabilities: { imports: [], exports: ['plugin.demo.body.summary'] },
      context: { datasets: [] },
      contributes: {},
    });
    const server = fakeServer();
    const registry = new PluginToolRegistry();
    registry.register(manifest, 1, () => 1, [
      {
        name: 'plugin.demo.body.summary',
        description: 'summary',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        effect: 'read',
        requiredScope: 'knowledge:read',
        timeoutMs: 1000,
        idempotency: 'none',
        execute: async () => ({ ok: true }),
      },
    ]);
    const controller = new AbortController();
    registry.registerTools(
      server as never,
      {
        authorize: async () => {},
        signal: controller.signal,
        track: async <T>(work: () => Promise<T>) => work(),
      } as never,
    );
    expect(server.tools.has('plugin_demo_body_summary')).toBe(true);
    const result = await server.tools.get('plugin_demo_body_summary')!({});
    expect(result.content[0]?.text).toBe('{"ok":true}');
  });

  it('wires the registry and context tools into the desktop single bridge', () => {
    const root = process.cwd();
    const tools = readFileSync(
      resolve(root, 'apps/desktop/src/main/modules/ai/local-agent-tools.ts'),
      'utf8',
    );
    const compose = readFileSync(
      resolve(root, 'apps/desktop/src/main/runtime/compose-ai.ts'),
      'utf8',
    );
    expect(tools).toContain('domains?.pluginTools?.registerTools(server, context)');
    expect(tools).toContain('registerContextTools(');
    expect(compose).toContain('readonly contextRoot?: string');
    expect(compose).toContain('new MarkdownContextService(');
    expect(compose).toContain('context: { service: contextService, readableDatasets }');
  });
});
