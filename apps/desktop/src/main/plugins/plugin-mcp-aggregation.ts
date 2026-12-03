import { z } from 'zod';
import type { PlatformContextService, LocalToolContext, LocalAgentToolBridge } from '@memoflow/ai';

type McpServer = Parameters<
  ConstructorParameters<typeof LocalAgentToolBridge>[0]['registerTools']
>[0];

/** Context tools join the existing MemoFlow endpoint; plugins never publish a second server. */
export function registerContextTools(
  server: McpServer,
  context: LocalToolContext,
  service: PlatformContextService,
  readableDatasets: () => readonly string[],
) {
  server.registerTool(
    'context_search',
    {
      description:
        'Search source Markdown blocks across host-readable context datasets with source lines and revisions.',
      inputSchema: z
        .object({
          query: z.string().max(500),
          datasetId: z.string().min(1).optional(),
          objectType: z.string().optional(),
          layer: z.enum(['daily', 'digest']).optional(),
          limit: z.number().int().min(1).max(100).default(20),
        })
        .strict(),
    },
    async ({ query, limit, ...filter }) => {
      await context.authorize('knowledge:read');
      const allowed = readableDatasets();
      if (filter.datasetId && !allowed.includes(filter.datasetId))
        throw new Error('NOT_AUTHORIZED');
      const datasets = filter.datasetId ? [filter.datasetId] : allowed;
      const chunks = (
        await Promise.all(
          datasets.map((datasetId) => service.search(query, { ...filter, datasetId }, limit)),
        )
      )
        .flat()
        .slice(0, limit);
      return { content: [{ type: 'text' as const, text: JSON.stringify(chunks) }] };
    },
  );
  server.registerTool(
    'context_get',
    {
      description: 'Read a host-readable source context document with provenance.',
      inputSchema: z.object({ path: z.string().min(1).max(1000) }).strict(),
    },
    async ({ path }) => {
      await context.authorize('knowledge:read');
      const document = await service.get(path);
      if (document && !readableDatasets().includes(document.datasetId))
        throw new Error('NOT_AUTHORIZED');
      return { content: [{ type: 'text' as const, text: JSON.stringify(document) }] };
    },
  );
}
