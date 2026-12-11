import { defineConfig } from 'tsup';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/ports/index.ts',
    'src/api/index.ts',
    'src/electron/index.ts',
    'src/testing/index.ts',
    'src/agent-gateway.ts',
    'src/adapters/index.ts',
  ],
  format: ['esm'],
  // Node 22 is the declared runtime floor. Keep the mandatory node: prefix
  // for prefix-only builtins (notably node:sqlite) in emitted ESM.
  target: 'node22',
  removeNodeProtocol: false,
  dts: false,
  clean: true,
  sourcemap: true,
  external: [
    'electron',
    '@memoflow/ai-client',
    '@memoflow/utils',
    '@memoflow/http-client',
    '@memoflow/database',
    'express',
    'zod',
  ],
});
