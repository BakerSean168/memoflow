import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryCapabilities } from '@memoflow/ai-contracts';
import type {
  MemoryCallContext,
  MemoryProviderPort,
  MemoryTurnContext,
} from '../application/ports/memory.port';
import {
  MemoryBindingSnapshot,
  type MemoryBindingRecord,
  type MemoryBindingStore,
  type MemoryOwner,
  type MemorySource,
} from './memory-bindings';
import { createMemoryBindingService } from './memory-binding-service';
import { createMemoryDraftService } from './memory-draft-service';
import { createMemoryPreviewService } from './memory-preview-service';
import { createMemoryScope } from './memory-scope';
import { createMemoryTurnService } from './memory-turn-service';
import * as entry from './memory-service';

const owner: MemoryOwner = { profileId: 'p_1', identityId: 'owner' };
const sourceId = 'private.notes';
const capabilities: MemoryCapabilities = { search: true, get: true, remember: true };

function ok<T>(result: { status: string } & Partial<{ value: T }>): T {
  if (result.status !== 'ok' || !('value' in result)) throw new Error(result.status);
  return result.value as T;
}

/**
 * The collaborators of one Profile, wired exactly like the service entry does.
 * Every service is constructed on its own here, so this spec covers the
 * contracts between them instead of one opaque entry point.
 */
async function createFixture() {
  const stored = new Map<string, MemoryBindingRecord[]>();
  const key = (value: MemoryOwner) => `${value.profileId}:${value.identityId}`;
  const store: MemoryBindingStore = {
    async load(value) {
      return structuredClone(stored.get(key(value)) ?? []);
    },
    async save(value, bindings, check) {
      check();
      stored.set(key(value), structuredClone(bindings));
    },
  };
  const revision = 'revision-1';
  const provider: MemoryProviderPort = {
    probe: vi.fn(async () => ({ status: 'ok' as const, revision, capabilities })),
    search: vi.fn(async ({ query }: { query: string }) => ({
      status: 'ok' as const,
      revision,
      items: [{ id: 'private', text: `Private note [${query}]`, truncated: false }],
    })),
    get: vi.fn(async () => ({
      status: 'ok' as const,
      revision,
      items: [{ id: 'private', text: 'Private note', truncated: false }],
    })),
    remember: vi.fn(async () => ({ status: 'saved' as const, revision: 'revision-2' })),
  };
  const generation = new AbortController();
  const source: MemorySource = {
    descriptor: {
      sourceId,
      contractVersion: 1,
      kind: 'external',
      displayName: 'Notes',
      capabilities,
    },
    grantKey: 'installation-1',
    generation: generation.signal,
    open: () => provider,
    async select() {
      return {
        status: 'ok' as const,
        destinationRef: 'bank-a',
        displayName: 'Notes bank-a',
        access: 'read_write' as const,
      };
    },
  };
  const snapshot = new MemoryBindingSnapshot();
  const scope = createMemoryScope({
    ...owner,
    sources: () => [source],
    isCurrent: () => true,
    now: () => 1000,
    timeoutMs: 200,
    snapshot,
  });
  const bindings = createMemoryBindingService({ ...owner, scope, snapshot, store });
  const previews = createMemoryPreviewService({ scope });
  const drafts = createMemoryDraftService({ scope, snapshot });
  const turn = createMemoryTurnService({ scope, previews });
  await bindings.load();

  const context: MemoryTurnContext = {
    ...owner,
    agentInstanceId: 'work',
    conversationId: 'chat',
    runId: 'turn',
    signal: new AbortController().signal,
  };
  const call: MemoryCallContext = context;

  async function bind() {
    const selection = ok(
      await bindings.select(call, { agentInstanceId: call.agentInstanceId, sourceId }),
    );
    const summary = ok(
      await bindings.bind(call, {
        agentInstanceId: call.agentInstanceId,
        sourceId,
        access: 'read_write',
        defaultWrite: true,
        input: { kind: 'selection', selectionId: selection.selectionId },
      }),
    );
    return { bindingId: summary.bindingId, bindingVersion: summary.bindingVersion };
  }

  async function rebind(target: { bindingId: string; bindingVersion: number }) {
    return bindings.bind(call, {
      agentInstanceId: call.agentInstanceId,
      sourceId,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'existing', ...target },
    });
  }

  async function preview(target: { bindingId: string; bindingVersion: number }) {
    return ok(
      await previews.preview(call, {
        agentInstanceId: call.agentInstanceId,
        conversationId: call.conversationId,
        ...target,
        operation: 'search',
        query: 'note',
      }),
    );
  }

  async function prepare(target: { bindingId: string; bindingVersion: number }, text: string) {
    return ok(
      await drafts.prepare(call, {
        agentInstanceId: call.agentInstanceId,
        conversationId: call.conversationId,
        ...target,
        text,
      }),
    );
  }

  function confirmation(draft: { bindingId: string; bindingVersion: number; draftId: string }) {
    return {
      agentInstanceId: call.agentInstanceId,
      conversationId: call.conversationId,
      bindingId: draft.bindingId,
      bindingVersion: draft.bindingVersion,
      draftId: draft.draftId,
    };
  }

  return {
    bindings,
    previews,
    drafts,
    turn,
    scope,
    snapshot,
    store,
    provider,
    context,
    call,
    bind,
    rebind,
    preview,
    prepare,
    confirmation,
  };
}

describe('memory service boundaries', () => {
  it('delivers exactly what the preview service produced', async () => {
    const fixture = await createFixture();
    const target = await fixture.bind();
    const preview = await fixture.preview(target);
    const [item] = preview.items;

    const delivered = await fixture.turn.resolve(fixture.context, [item.ref]);
    expect(delivered).toEqual([
      {
        ref: item.ref,
        status: 'resolved',
        section: expect.objectContaining({
          category: 'memory',
          trust: 'memory',
          sensitivity: 'private',
          source: sourceId,
          content: 'Private note [note]',
          truncated: false,
        }),
      },
    ]);
    expect(fixture.provider.search).toHaveBeenCalledTimes(1);
  });

  it('omits a preview the binding service invalidated', async () => {
    const fixture = await createFixture();
    const target = await fixture.bind();
    const preview = await fixture.preview(target);
    const [item] = preview.items;
    expect((await fixture.turn.resolve(fixture.context, [item.ref]))[0].status).toBe('resolved');

    const rebound = ok(await fixture.rebind(target));
    expect(rebound.bindingVersion).toBe(target.bindingVersion + 1);
    const afterRebind = await fixture.turn.resolve(fixture.context, [item.ref]);
    expect(afterRebind[0].status).not.toBe('resolved');
    expect(afterRebind[0].ref).toBe(item.ref);
  });

  it('refuses a draft the binding service invalidated and writes nothing', async () => {
    const fixture = await createFixture();
    const target = await fixture.bind();
    const draft = await fixture.prepare(target, 'durable text');
    await fixture.rebind(target);

    const result = await fixture.drafts.confirm(fixture.context, fixture.confirmation(draft));
    expect(result.status).not.toBe('saved');
    expect(fixture.provider.remember).not.toHaveBeenCalled();
  });

  it('consumes one draft once and never retries an ambiguous write', async () => {
    const fixture = await createFixture();
    const target = await fixture.bind();
    const draft = await fixture.prepare(target, 'durable text');
    const request = fixture.confirmation(draft);

    const first = fixture.drafts.confirm(fixture.context, request);
    const second = fixture.drafts.confirm(fixture.context, request);
    await vi.waitFor(() => expect(fixture.provider.remember).toHaveBeenCalledTimes(1));
    expect((await second).status).not.toBe('saved');
    expect((await first).status).toBe('saved');
    expect(fixture.provider.remember).toHaveBeenCalledTimes(1);

    const ambiguous = await fixture.prepare(target, 'ambiguous text');
    fixture.provider.remember.mockResolvedValueOnce({ status: 'unknown' });
    expect(
      (await fixture.drafts.confirm(fixture.context, fixture.confirmation(ambiguous))).status,
    ).toBe('unknown');
    expect(fixture.provider.remember).toHaveBeenCalledTimes(2);
  });

  it('keeps the memory services free of driver, Electron and file system dependencies', () => {
    const directory = import.meta.dirname;
    const files = fs
      .readdirSync(directory)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = fs.readFileSync(path.join(directory, file), 'utf8');
      const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
      for (const specifier of specifiers) {
        expect(specifier).not.toBe('electron');
        expect(specifier).not.toMatch(/^node:(fs|path|os|child_process)\b/u);
        expect(specifier).not.toMatch(/local-agent|\/driver/u);
      }
    }
  });

  it('keeps the service entry an assembly of the collaborators', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'memory-service.ts'), 'utf8');
    const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    expect(
      specifiers.every(
        (specifier) =>
          specifier.startsWith('./memory-') || specifier === '../application/ports/memory.port',
      ),
    ).toBe(true);
    expect(Object.keys(entry).sort()).toEqual(['MemoryBindingRecordSchema', 'createMemoryService']);
  });
});
