import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MarkdownContextService } from '@memoflow/ai';
import { PluginManifestSchema } from '@memoflow/plugin-contracts';
import { createContextCapabilityFacade } from './context-capability-facade';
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

  it('drives write -> search -> get through the real service and reports provenance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'memoflow-context-read-'));
    const files = join(root, 'files');
    const service = new MarkdownContextService(files, `file:${join(files, 'context-index.db')}`);
    try {
      const facade = createContextCapabilityFacade(service, {
        pluginId: 'bodysense',
        datasetIds: new Set(['bodysense.body']),
      });
      const assessmentId = 'assessment-2026-12-07';
      const summary = '# 深蹲评估\n膝盖 无痛\n## 训练计划\n| 动作 | 重量 |\n| 哑铃深蹲 | 5kg |';
      const saved = await facade.writeOwn({
        datasetId: 'bodysense.body',
        objectType: 'assessment',
        objectId: assessmentId,
        revision: null,
        status: 'user_confirmed',
        sourceRef: `assessment:${assessmentId}`,
        observedAt: '2026-12-07',
        layer: 'daily',
        summary,
      });
      expect(saved.revision).toMatch(/^[a-f0-9]{64}$/);

      // A document in an undeclared, unreadable dataset proves the negative paths.
      const privateDoc = await service.write({
        document: {
          datasetId: 'private.body',
          objectType: 'assessment',
          objectId: 'hidden',
          layer: 'daily',
          status: 'user_confirmed',
          sourceRef: 'assessment:hidden',
          observedAt: '2026-12-07',
          content: '# Hidden\n哑铃 秘密',
        },
        expectedRevision: null,
      });
      const [privateHit] = await service.search('秘密', { datasetId: 'private.body' });

      const server = fakeServer();
      registerContextTools(
        server as never,
        { authorize: vi.fn(async () => {}) } as never,
        service,
        () => ['bodysense.body'],
      );
      const search = server.tools.get('context_search')!;
      const get = server.tools.get('context_get')!;
      const parse = (result: { content: Array<{ text: string }> }) =>
        JSON.parse(result.content[0]!.text);

      // Search by a summary term, never by the id, then locate the assessment.
      const hits = parse(await search({ query: '哑铃', limit: 20 }));
      const hit = hits.find((item: { objectId?: string }) => item.objectId === assessmentId);
      expect(hit).toBeTruthy();
      expect(hit).toMatchObject({
        datasetId: 'bodysense.body',
        objectType: 'assessment',
        objectId: assessmentId,
        status: 'user_confirmed',
        sourceRef: `assessment:${assessmentId}`,
        observedAt: '2026-12-07',
        layer: 'daily',
        revision: saved.revision,
      });

      // Both the dataset-scoped and the federated (unscoped) calls hit it.
      const scoped = parse(await search({ query: '哑铃', datasetId: 'bodysense.body', limit: 20 }));
      expect(scoped.some((item: { objectId?: string }) => item.objectId === assessmentId)).toBe(
        true,
      );

      // The objectType filter is applied for real: an assessment is not a metric.
      const metrics = parse(await search({ query: '哑铃', objectType: 'metric', limit: 20 }));
      expect(metrics).toHaveLength(0);

      // context_get returns the full document, frontmatter intact.
      const document = parse(await get({ path: hit.path }));
      expect(document).toMatchObject({
        datasetId: 'bodysense.body',
        objectType: 'assessment',
        objectId: assessmentId,
        status: 'user_confirmed',
        sourceRef: `assessment:${assessmentId}`,
        observedAt: '2026-12-07',
        layer: 'daily',
        revision: saved.revision,
        content: summary,
      });

      // Undeclared datasets are rejected for both search and get.
      await expect(search({ query: '哑铃', datasetId: 'private.body', limit: 20 })).rejects.toThrow(
        'NOT_AUTHORIZED',
      );
      await expect(get({ path: privateHit.path })).rejects.toThrow('NOT_AUTHORIZED');

      // A deleted document leaves the index.
      await service.delete(hit.path, hit.revision);
      expect(parse(await search({ query: '哑铃', limit: 20 }))).toHaveLength(0);

      // The hit alone is enough to cite source and revision.
      const citation = `根据 ${hit.datasetId} 的 ${hit.objectType} ${hit.objectId}（来源 ${hit.sourceRef}，状态 ${hit.status}，revision ${hit.revision}）建议哑铃深蹲 5kg。`;
      expect(citation).toContain(hit.sourceRef);
      expect(citation).toContain(hit.revision);
      void privateDoc;
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('wires the registry and context tools into the desktop single bridge', () => {
    // The tool surface is split by responsibility; the single-bridge assembly
    // lives in the surface module behind the `local-agent-tools.ts` facade.
    const tools = readFileSync(
      new URL('../modules/ai/local-agent-tools-surface.ts', import.meta.url),
      'utf8',
    );
    const facade = readFileSync(
      new URL('../modules/ai/local-agent-tools.ts', import.meta.url),
      'utf8',
    );
    const compose = readFileSync(new URL('../runtime/compose-ai.ts', import.meta.url), 'utf8');
    expect(tools).toContain('domains?.pluginTools?.registerTools(server, context)');
    expect(tools).toContain('registerContextTools(');
    expect(facade).toContain('registerDesktopToolSurface(server, context, {');
    expect(compose).toContain('readonly contextRoot?: string');
    expect(compose).toContain('new MarkdownContextService(');
    expect(compose).toContain('context: { service: contextService, readableDatasets }');
  });
});
