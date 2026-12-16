import { describe, expect, it } from 'vitest';
import type {
  MemoryProviderPort,
  MemoryServicePort,
  MemoryTurnPort,
  MemoryTurnContext,
} from '../../../index';
import {
  MemoryRequestSchemas,
  MemoryResultSchemas,
  type MemoryRequest,
} from '@memoflow/ai-contracts';

const context: MemoryTurnContext = {
  identityId: 'owner',
  profileId: 'profile',
  agentInstanceId: 'work',
  conversationId: 'conversation',
  runId: 'run',
  signal: new AbortController().signal,
};
const target = {
  agentInstanceId: context.agentInstanceId,
  conversationId: context.conversationId,
  bindingId: 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4',
  bindingVersion: 3,
};

describe('memory port consumers', () => {
  it('previews a read-only file and drops a revoked selection before dispatch', async () => {
    const file: MemoryProviderPort = {
      async probe() {
        return { status: 'ok', revision: 'v1', capabilities: { get: true } };
      },
      async get() {
        return {
          status: 'ok',
          revision: 'v1',
          items: [{ id: 'line-1', text: 'Reference', truncated: false }],
        };
      },
    };
    const ref = 'mem_67559be1-0914-4dbc-a15d-f51f378bccf9';
    const sourceId = 'local.markdown';
    const service: Pick<MemoryServicePort, 'preview'> = {
      async preview({ signal }, request) {
        if (!file.get || request.operation !== 'get') return { status: 'unavailable' };
        const read = await file.get({ signal, limit: 1, maxChars: 100 });
        if (read.status !== 'ok') return read;
        return {
          status: 'ok',
          value: {
            ...target,
            sourceId,
            issuedAt: 1,
            expiresAt: 1001,
            items: read.items.map(({ text, truncated }) => ({
              ref,
              text,
              truncated,
              tokenCount: 3,
            })),
          },
        };
      },
    };
    const request = MemoryRequestSchemas.preview.parse({ ...target, operation: 'get' });
    const preview = MemoryResultSchemas.preview.parse(await service.preview(context, request));
    if (preview.status !== 'ok') throw new Error(preview.status);
    const turn: MemoryTurnPort = {
      async resolve(_context, refs) {
        return refs.map((ref) => ({
          ref,
          status: 'resolved',
          section: {
            id: 'section-1',
            category: 'memory',
            source: sourceId,
            trust: 'memory',
            sensitivity: 'private',
            provenance: { kind: 'memory' },
            tokenBudget: 4,
            tokenCount: 3,
            truncated: false,
            content: preview.value.items[0].text,
          },
        }));
      },
      async revalidate(_context, items) {
        return items.map(({ ref }) => ({ ref, status: 'unauthorized' }));
      },
    };
    const resolved = await turn.resolve(
      context,
      preview.value.items.map((item) => item.ref),
    );
    expect(resolved[0].status).toBe('resolved');
    expect(await turn.revalidate(context, resolved)).toEqual([{ ref, status: 'unauthorized' }]);
    expect(file.remember).toBeUndefined();
  });

  it('keeps the revision private and preserves an ambiguous external write outcome', async () => {
    const external: MemoryProviderPort = {
      async probe() {
        return { status: 'ok', revision: 'v1', capabilities: { search: true, remember: true } };
      },
      async search({ query }) {
        return {
          status: 'ok',
          revision: 'v1',
          items: [{ id: '1', text: query, truncated: false }],
        };
      },
      async remember({ expectedRevision }) {
        return expectedRevision === 'v1' ? { status: 'unknown' } : { status: 'conflict' };
      },
    };
    const confirm: MemoryRequest<'confirm'> = {
      ...target,
      draftId: 'ef634632-f727-45a1-8728-fefc6ed0b692',
    };
    const { draftId } = MemoryRequestSchemas.confirm.parse(confirm);
    const input = { draftId, text: 'Project note', signal: context.signal };
    expect(
      await external.remember?.({
        ...input,
        draftId: '37cdb374-23fb-4dd8-b2c6-9a9af59331e4',
        expectedRevision: 'old',
      }),
    ).toEqual({
      status: 'conflict',
    });
    const outcome = await external.remember?.({ ...input, expectedRevision: 'v1' });
    expect(MemoryResultSchemas.confirm.parse(outcome)).toEqual({ status: 'unknown' });
  });
});
