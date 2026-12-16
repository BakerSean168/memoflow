import { expect, it } from 'vitest';
import { MemoryRequestSchemas, MemoryResultSchemas } from '@memoflow/ai-contracts';
import type { MemoryClient } from './index';

it('requires a fresh preview on expiry and keeps local cancellation out of the request', async () => {
  const client: Pick<MemoryClient, 'preview'> = {
    async preview(request, signal) {
      const input = MemoryRequestSchemas.preview.parse(request);
      expect(input).not.toHaveProperty('signal');
      return MemoryResultSchemas.preview.parse({
        status: signal?.aborted ? 'cancelled' : 'expired',
      });
    },
  };
  const request = {
    operation: 'search',
    query: 'reports',
    agentInstanceId: 'work',
    conversationId: 'conversation',
    bindingId: 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4',
    bindingVersion: 3,
  } as const;
  expect(await client.preview(request)).toEqual({ status: 'expired' });
  expect(await client.preview(request, AbortSignal.abort())).toEqual({ status: 'cancelled' });
});
