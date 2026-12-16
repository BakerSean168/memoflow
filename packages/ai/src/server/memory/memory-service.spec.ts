import { describe, expect, it, vi } from 'vitest';
import { MEMORY_MAX_TTL_MS, type MemoryFailure } from '@memoflow/ai-contracts';
import type { MemoryProviderPort, MemoryTurnContext } from '../application/ports/memory.port';
import { createMemoryService, type MemoryBindingStore, type MemorySource } from './memory-service';

const owner = { profileId: 'p_1', identityId: 'owner' };
const agent = { agentInstanceId: 'work' };
const context: MemoryTurnContext = {
  ...owner, ...agent, conversationId: 'chat', runId: 'turn', signal: new AbortController().signal,
};
const sourceId = 'private.notes';
const selector = { ...agent, sourceId };

function ok<T>(result: MemoryFailure | { status: 'ok'; value: T }): T {
  if (result.status !== 'ok') throw new Error(result.status);
  return result.value;
}

async function setup() {
  let stored: Awaited<ReturnType<MemoryBindingStore['load']>> = [];
  const store: MemoryBindingStore = {
    async load() { return structuredClone(stored); },
    async save(_owner, bindings) { stored = structuredClone(bindings); },
  };
  let bank = 'bank-a';
  let revision = 'revision';
  let current = true;
  let now = 1000;
  const generation = new AbortController();
  const capabilities = { search: true, remember: true } as const;
  const search = vi.fn(async ({ query }: { query: string }) => ({
    status: 'ok' as const, revision, items: [{ id: 'private', text: query, truncated: false }],
  }));
  const remember = vi.fn(async () => ({ status: 'saved' as const, revision: 'updated' }));
  const provider: MemoryProviderPort = {
    async probe() { return { status: 'ok', revision, capabilities }; },
    search, remember,
  };
  const open = vi.fn(() => provider);
  const source: MemorySource = {
    descriptor: { sourceId, contractVersion: 1, kind: 'external', displayName: 'Notes', capabilities },
    generation: generation.signal, grantKey: 'installation-1', open,
    async select() { return { status: 'ok', destinationRef: bank, displayName: 'Notes', access: 'read_write' }; },
  };
  const start = () => createMemoryService({
    ...owner, store, sources: () => [source], now: () => now,
    isCurrent: (_ctx, conversation) => current && conversation !== 'foreign',
  });
  const service = await start();
  async function bind(ctx = context, access: 'read' | 'read_write' = 'read_write') {
    const request = { agentInstanceId: ctx.agentInstanceId, sourceId };
    const { selectionId } = ok(await service.select(ctx, request));
    const { bindingId, bindingVersion } = ok(await service.bind(ctx, {
      ...request, access, defaultWrite: access === 'read_write', input: { kind: 'selection', selectionId },
    }));
    return { agentInstanceId: ctx.agentInstanceId, bindingId, bindingVersion };
  }
  const target = await bind();
  const turn = { ...target, conversationId: context.conversationId };
  const preview = { ...turn, operation: 'search' as const, query: ' reference ' };
  const prepare = { ...turn, text: 'exact text' };
  const draft = async () => ({ ...turn, draftId: ok(await service.prepare(context, prepare)).draftId });
  const ref = async () => ok(await service.preview(context, preview)).items[0].ref;
  return {
    service, provider, search, remember, open, start, store, source, generation,
    bind, target, turn, preview, prepare, draft, ref,
    switchBank() { bank = 'bank-b'; }, edit() { revision = 'changed'; },
    expire() { now += MEMORY_MAX_TTL_MS; }, deactivate() { current = false; },
  };
}

describe('host memory grants', () => {
  it('rejects foreign owners, agents, conversations, stale versions and extra selectors before a query', async () => {
    const { service, search, preview } = await setup();
    for (const patch of [{ profileId: 'p_2' }, { identityId: 'guest' }, { agentInstanceId: 'other' }]) {
      expect((await service.preview({ ...context, ...patch }, preview)).status).toBe('unauthorized');
    }
    for (const patch of [{ conversationId: 'foreign' }, { bindingVersion: 9 }, { query: ' ' }, { bank: 'private' }]) {
      expect((await service.preview(context, { ...preview, ...patch })).status).not.toBe('ok');
    }
    expect(search).not.toHaveBeenCalled();
  });
});
