import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Run in apps/server, with the pinned checkout's own pack config and dependencies.
const configPath = path.resolve('vite.config.ts');
const { default: config } = await import(pathToFileURL(configPath).href);
const { build } = await import(
  pathToFileURL(path.resolve('node_modules/vite-plus/dist/pack.js')).href
);
const source = path.resolve('src/mcp/McpHttpServer.ts');
const anchor = 'export const layerTools = Layer.mergeAll(';
const admission = 'Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),';
const extension = readFileSync(new URL('./business-layer.mjs', import.meta.url), 'utf8');
let applied = false;
await build({
  ...config.pack,
  config: false,
  plugins: [
    ...config.pack.plugins,
    {
      name: 'memoflow:business-tools',
      transform(code, id) {
        if (path.resolve(id) !== source) return;
        if (code.split(anchor).length !== 2 || code.split(admission).length !== 2)
          throw new Error('T3 toolkit registration changed');
        applied = true;
        return code
          .replace(
            admission,
            () =>
              'Effect.provideService(McpInvocationContext.McpInvocationContext, yield* businessDiscovery(request, admitted)),',
          )
          .replace(anchor, () => [extension, anchor, '  memoFlowLayer,'].join('\n'));
      },
    },
  ],
});
if (!applied) throw new Error('Missing MemoFlow toolkit registration');
