import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  MEMORY_MAX_TTL_MS,
  type MemoryCapabilities,
  type MemoryFailure,
} from '@memoflow/ai-contracts';
import type {
  MemoryCallContext,
  MemoryProviderPort,
  MemoryProviderItem,
  MemoryTurnContext,
} from '../application/ports/memory.port';
import {
  createMemoryService,
  type MemoryBindingRecord,
  type MemoryBindingStore,
  type MemoryOwner,
  type MemorySource,
} from './memory-service';

const owner = { profileId: 'p_1', identityId: 'owner' };
const agent = { agentInstanceId: 'work' };
const sourceId = 'private.notes';

function ok<T>(result: MemoryFailure | { status: 'ok'; value: T }): T {
  if (result.status !== 'ok') throw new Error(result.status);
  return result.value;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryStore() {
  const records = new Map<string, readonly MemoryBindingRecord[]>();
  const key = (value: MemoryOwner) => `${value.profileId}\0${value.identityId}`;
  const store: MemoryBindingStore = {
    async load(value) {
      return structuredClone(records.get(key(value)) ?? []);
    },
    async save(value, bindings, check) {
      check();
      records.set(key(value), structuredClone(bindings));
    },
  };
  return { store, records, key };
}

type MemoryProbe = MemoryProviderPort['probe'];
type MemorySearch = NonNullable<MemoryProviderPort['search']>;
type MemoryGet = NonNullable<MemoryProviderPort['get']>;
type MemoryRemember = NonNullable<MemoryProviderPort['remember']>;

interface ProviderControl {
  provider: MemoryProviderPort;
  probe: Mock<MemoryProbe>;
  search: Mock<MemorySearch>;
  get: Mock<MemoryGet>;
  remember: Mock<MemoryRemember>;
}

async function setup(
  options: {
    owner?: MemoryOwner;
    store?: MemoryBindingStore;
    bindTarget?: boolean;
    timeoutMs?: number;
    capabilities?: MemoryCapabilities;
    kind?: MemorySource['descriptor']['kind'];
    grantKey?: string;
  } = {},
) {
  const activeOwner = options.owner ?? owner;
  const storeState = createMemoryStore();
  const store = options.store ?? storeState.store;
  let bank = 'bank-a';
  let revision = 'revision';
  let current = true;
  let now = 1000;
  let items: MemoryProviderItem[] = [{ id: 'private', text: 'Private note', truncated: false }];
  const capabilities: MemoryCapabilities = options.capabilities ?? {
    search: true,
    get: true,
    remember: true,
  };
  const generation = new AbortController();
  const providers = new Map<string, ProviderControl>();

  function controlFor(destinationRef: string): ProviderControl {
    const existing = providers.get(destinationRef);
    if (existing) return existing;
    const probe: Mock<MemoryProbe> = vi.fn(async () => ({
      status: 'ok' as const,
      revision,
      capabilities,
    }));
    const search: Mock<MemorySearch> = vi.fn(async ({ query }: { query: string }) => ({
      status: 'ok' as const,
      revision,
      items: items.map((item) => ({ ...item, text: `${item.text} [${query}]` })),
    }));
    const get: Mock<MemoryGet> = vi.fn(async () => ({
      status: 'ok' as const,
      revision,
      items: items.map((item) => ({ ...item })),
    }));
    const remember: Mock<MemoryRemember> = vi.fn(async () => ({
      status: 'saved' as const,
      revision: 'updated',
    }));
    const provider: MemoryProviderPort = { probe, search, get, remember };
    const control = { provider, probe, search, get, remember };
    providers.set(destinationRef, control);
    return control;
  }

  const open = vi.fn((destinationRef: string) => controlFor(destinationRef).provider);
  const source: MemorySource = {
    descriptor: {
      sourceId,
      contractVersion: 1,
      kind: options.kind ?? 'external',
      displayName: 'Notes',
      capabilities,
    },
    generation: generation.signal,
    grantKey: options.grantKey ?? 'installation-1',
    open,
    async select() {
      return {
        status: 'ok',
        destinationRef: bank,
        displayName: `Notes ${bank}`,
        access: 'read_write',
      };
    },
  };
  // The host may rebuild a source under the same id. The live source is the
  // only entry point of the catalog, so a rebuild is visible to every check.
  let activeSource = source;
  let rebuilds = 0;
  const isCurrent = (ctx: MemoryCallContext, conversationId?: string) =>
    current && conversationId !== 'foreign' && ctx.agentInstanceId !== 'foreign';
  const start = (
    overrides: {
      owner?: MemoryOwner;
      sources?: () => readonly MemorySource[];
      isCurrent?: typeof isCurrent;
      now?: () => number;
    } = {},
  ) =>
    createMemoryService({
      ...activeOwner,
      store,
      sources: () => [activeSource],
      isCurrent,
      now: () => now,
      timeoutMs: options.timeoutMs ?? 200,
      ...overrides,
    });
  const service = await start();
  const context: MemoryTurnContext = {
    ...activeOwner,
    ...agent,
    conversationId: 'chat',
    runId: 'turn',
    signal: new AbortController().signal,
  };
  async function bind(
    ctx: MemoryCallContext = context,
    config: { access?: 'read' | 'read_write'; defaultWrite?: boolean; bank?: string } = {},
  ) {
    if (config.bank) bank = config.bank;
    const request = { agentInstanceId: ctx.agentInstanceId, sourceId };
    const { selectionId } = ok(await service.select(ctx, request));
    const access = config.access ?? 'read_write';
    const { bindingId, bindingVersion } = ok(
      await service.bind(ctx, {
        ...request,
        access,
        defaultWrite: config.defaultWrite ?? access === 'read_write',
        input: { kind: 'selection', selectionId },
      }),
    );
    return { agentInstanceId: ctx.agentInstanceId, bindingId, bindingVersion };
  }
  /** A pending picker grant of the host, not yet bound. */
  async function select(ctx: MemoryCallContext = context) {
    return ok(await service.select(ctx, { agentInstanceId: ctx.agentInstanceId, sourceId }));
  }
  const target = options.bindTarget === false ? undefined : await bind();
  const turn = target ? { ...target, conversationId: context.conversationId } : undefined;
  const previewInput = turn
    ? { ...turn, operation: 'search' as const, query: ' reference ' }
    : undefined;
  const prepareInput = turn ? { ...turn, text: 'exact text' } : undefined;
  const draft = async (text = 'exact text') => {
    if (!prepareInput) throw new Error('Missing prepared target');
    return ok(await service.prepare(context, { ...prepareInput, text }));
  };
  const ref = async () => {
    if (!previewInput) throw new Error('Missing preview target');
    return ok(await service.preview(context, previewInput)).items[0].ref;
  };
  const confirmInput = (value: Awaited<ReturnType<typeof draft>>) => ({
    agentInstanceId: value.agentInstanceId,
    conversationId: value.conversationId,
    bindingId: value.bindingId,
    bindingVersion: value.bindingVersion,
    draftId: value.draftId,
  });
  return {
    service,
    start,
    store,
    storeState,
    source,
    generation,
    providers,
    open,
    controlFor,
    context,
    target,
    turn,
    previewInput,
    prepareInput,
    bind,
    select,
    draft,
    ref,
    confirmInput,
    /** Replace the source under the same id, as a reinstall or remap does. */
    rebuildSource(next: { grantKey?: string } = {}) {
      rebuilds += 1;
      const rebuilt: MemorySource = {
        descriptor: { ...source.descriptor },
        generation: new AbortController().signal,
        grantKey: next.grantKey ?? `installation-${rebuilds + 1}`,
        open,
        async select() {
          return {
            status: 'ok',
            destinationRef: bank,
            displayName: `Notes ${bank}`,
            access: 'read_write',
          };
        },
      };
      activeSource = rebuilt;
      return rebuilt;
    },
    control(destinationRef = 'bank-a') {
      return controlFor(destinationRef);
    },
    edit(nextRevision = 'changed', nextItems?: MemoryProviderItem[]) {
      revision = nextRevision;
      if (nextItems) items = nextItems;
    },
    expire() {
      now += MEMORY_MAX_TTL_MS;
    },
    deactivate() {
      current = false;
    },
  };
}

describe('host memory grants', () => {
  it('does not transfer a selection, grant or draft to a new Agent reusing a slug', async () => {
    const { service, context, bind, start, confirmInput, control } = await setup({
      bindTarget: false,
    });
    const old = { ...context, agentKey: 'old-connection' };
    const fresh = { ...context, agentKey: 'new-connection' };
    const target = await bind(old);
    const request = { ...target, conversationId: 'chat', text: 'private' };
    const draft = ok(await service.prepare(old, request));
    expect((await service.confirm(fresh, confirmInput(draft))).status).toBe('unauthorized');
    expect(control().remember).not.toHaveBeenCalled();
    const picked = ok(await service.select(old, { ...agent, sourceId }));
    expect(
      (
        await service.bind(fresh, {
          ...agent,
          sourceId,
          access: 'read',
          defaultWrite: false,
          input: { kind: 'selection', selectionId: picked.selectionId },
        })
      ).status,
    ).toBe('unauthorized');
    const restarted = await start();
    expect(ok(await restarted.discover(old, agent)).bindings).toHaveLength(1);
    expect(ok(await restarted.discover(fresh, agent)).bindings).toHaveLength(0);
    expect((await restarted.prepare(fresh, request)).status).toBe('unauthorized');
  });

  it('checks the live owner after write probing and before dispatch', async () => {
    const { service, context, draft, confirmInput, control } = await setup();
    const prepared = await draft();
    const result = await service.confirm(
      { ...context, verifyWriteScope: async () => false },
      confirmInput(prepared),
    );
    expect(result.status).toBe('unauthorized');
    expect(control().remember).not.toHaveBeenCalled();
  });

  it('rejects foreign owners, agents, conversations, stale versions and extra selectors before a query', async () => {
    const { service, control, previewInput, context } = await setup();
    for (const patch of [
      { profileId: 'p_2' },
      { identityId: 'guest' },
      { agentInstanceId: 'other' },
    ]) {
      expect((await service.preview({ ...context, ...patch }, previewInput!)).status).toBe(
        'unauthorized',
      );
    }
    for (const patch of [
      { conversationId: 'foreign' },
      { bindingVersion: 9 },
      { query: ' ' },
      { bank: 'private' },
    ]) {
      expect((await service.preview(context, { ...previewInput!, ...patch })).status).not.toBe(
        'ok',
      );
    }
    expect(control().search).not.toHaveBeenCalled();
    expect(control().get).not.toHaveBeenCalled();
    expect(control().probe).not.toHaveBeenCalled();
    expect(control().remember).not.toHaveBeenCalled();
  });

  it('isolates two Profiles and never revives bindings or temporary references across owners', async () => {
    const shared = createMemoryStore();
    const first = await setup({ store: shared.store });
    const otherOwner = { profileId: 'p_2', identityId: 'other' };
    const second = await setup({
      owner: otherOwner,
      store: shared.store,
      bindTarget: false,
    });
    const draft = await first.draft();
    const oldRef = await first.ref();

    expect(ok(await second.service.discover(second.context, agent)).bindings).toEqual([]);
    expect(
      (
        await second.service.preview(second.context, {
          ...first.previewInput!,
          agentInstanceId: second.context.agentInstanceId,
        })
      ).status,
    ).not.toBe('ok');
    expect(
      (
        await second.service.revoke(second.context, {
          agentInstanceId: second.context.agentInstanceId,
          bindingId: first.target!.bindingId,
          bindingVersion: first.target!.bindingVersion,
        })
      ).status,
    ).not.toBe('ok');

    const restarted = await first.start();
    expect(ok(await restarted.discover(first.context, agent)).bindings).toEqual([
      expect.objectContaining({
        bindingId: first.target!.bindingId,
        bindingVersion: first.target!.bindingVersion,
        state: 'active',
      }),
    ]);
    expect((await restarted.resolve(first.context, [oldRef]))[0].status).toBe('expired');
    expect((await restarted.confirm(first.context, first.confirmInput(draft))).status).not.toBe(
      'saved',
    );
    expect(first.control().remember).not.toHaveBeenCalled();
    expect(shared.records.get(shared.key(owner))).toHaveLength(1);
    expect(shared.records.get(shared.key(otherOwner))).toBeUndefined();
  });

  it('isolates two Agents in one Profile and keeps default write targets separate', async () => {
    const { service, context, bind, control, previewInput } = await setup();
    const otherAgent = { ...context, agentInstanceId: 'personal' };
    const otherTarget = await bind(otherAgent, { bank: 'bank-b' });

    expect(ok(await service.discover(context, agent)).bindings).toHaveLength(1);
    expect(
      ok(await service.discover(otherAgent, { agentInstanceId: otherAgent.agentInstanceId }))
        .bindings,
    ).toHaveLength(1);

    expect(
      (
        await service.preview(context, {
          ...previewInput!,
          agentInstanceId: otherAgent.agentInstanceId,
          bindingId: otherTarget.bindingId,
          bindingVersion: otherTarget.bindingVersion,
        })
      ).status,
    ).toBe('unauthorized');
    expect(
      (
        await service.revoke(context, {
          agentInstanceId: otherAgent.agentInstanceId,
          bindingId: otherTarget.bindingId,
          bindingVersion: otherTarget.bindingVersion,
        })
      ).status,
    ).toBe('unauthorized');
    expect(control('bank-a').search).not.toHaveBeenCalled();
    expect(control('bank-b').search).not.toHaveBeenCalled();

    const otherDraft = ok(
      await service.prepare(otherAgent, {
        agentInstanceId: otherAgent.agentInstanceId,
        conversationId: otherAgent.conversationId,
        bindingId: otherTarget.bindingId,
        bindingVersion: otherTarget.bindingVersion,
        text: 'other text',
      }),
    );
    await bind(context, { bank: 'bank-b' });
    expect(
      (
        await service.confirm(otherAgent, {
          agentInstanceId: otherDraft.agentInstanceId,
          conversationId: otherDraft.conversationId,
          bindingId: otherDraft.bindingId,
          bindingVersion: otherDraft.bindingVersion,
          draftId: otherDraft.draftId,
        })
      ).status,
    ).not.toBe('saved');
    expect(control('bank-b').remember).not.toHaveBeenCalled();
  });

  it('keeps two banks of the same source isolated per Agent and binding', async () => {
    const { service, context, bind, control, open } = await setup();
    const otherAgent = { ...context, agentInstanceId: 'personal' };
    const bankA = await bind(context, { bank: 'bank-a' });
    const bankB = await bind(otherAgent, { bank: 'bank-b' });

    const resultA = ok(
      await service.preview(context, {
        conversationId: context.conversationId,
        ...bankA,
        operation: 'search',
        query: 'alpha',
      }),
    );
    const resultB = ok(
      await service.preview(otherAgent, {
        conversationId: otherAgent.conversationId,
        ...bankB,
        operation: 'search',
        query: 'beta',
      }),
    );
    expect(resultA.items[0].text).toContain('alpha');
    expect(resultB.items[0].text).toContain('beta');
    expect(open).toHaveBeenCalledWith('bank-a', expect.any(AbortSignal));
    expect(open).toHaveBeenCalledWith('bank-b', expect.any(AbortSignal));
    expect(control('bank-a').search).toHaveBeenCalledTimes(1);
    expect(control('bank-b').search).toHaveBeenCalledTimes(1);

    const oldRefA = resultA.items[0].ref;
    expect(
      (
        await service.revoke(context, {
          agentInstanceId: context.agentInstanceId,
          bindingId: bankA.bindingId,
          bindingVersion: bankA.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect((await service.resolve(context, [oldRefA]))[0].status).not.toBe('resolved');
    expect((await service.resolve(otherAgent, [resultB.items[0].ref]))[0].status).toBe('resolved');
  });

  it('rejects reads without querying and rejects writes without dispatching remember', async () => {
    const readOnly = await setup({ capabilities: { search: true }, bindTarget: false });
    expect(
      (
        await readOnly.service.bind(readOnly.context, {
          agentInstanceId: readOnly.context.agentInstanceId,
          sourceId,
          access: 'read_write',
          defaultWrite: true,
          input: { kind: 'selection', selectionId: '00000000-0000-4000-8000-000000000000' },
        })
      ).status,
    ).toBe('unavailable');
    expect(readOnly.open).not.toHaveBeenCalled();
    expect(readOnly.control().remember).not.toHaveBeenCalled();

    const readTarget = await readOnly.bind(readOnly.context, { access: 'read' });
    const readDraft = await readOnly.service.prepare(readOnly.context, {
      conversationId: readOnly.context.conversationId,
      ...readTarget,
      text: 'blocked',
    });
    expect(readDraft.status).toBe('unauthorized');
    expect(readOnly.control().remember).not.toHaveBeenCalled();
    expect(readOnly.control().probe).not.toHaveBeenCalled();

    const { service, context, draft, confirmInput, control, edit, expire } = await setup();
    const pending = await draft();
    expect((await service.confirm(context, confirmInput(pending))).status).toBe('saved');
    expect((await service.confirm(context, confirmInput(pending))).status).not.toBe('saved');
    expect(control().remember).toHaveBeenCalledTimes(1);

    const stale = await draft();
    edit('changed-revision');
    expect((await service.confirm(context, confirmInput(stale))).status).toBe('conflict');
    expect(control().remember).toHaveBeenCalledTimes(1);

    const expired = await draft();
    expire();
    expect((await service.confirm(context, confirmInput(expired))).status).toBe('expired');
    expect(control().remember).toHaveBeenCalledTimes(1);
  });

  it('executes one of two concurrent confirmations and consumes the exact draft once', async () => {
    const { service, context, draft, confirmInput, control } = await setup();
    const pending = await draft();
    const gate = deferred<{ status: 'saved'; revision: string }>();
    control().remember.mockImplementationOnce(() => gate.promise);

    const first = service.confirm(context, confirmInput(pending));
    const second = service.confirm(context, confirmInput(pending));
    await vi.waitFor(() => expect(control().remember).toHaveBeenCalledTimes(1));
    expect((await second).status).not.toBe('saved');
    gate.resolve({ status: 'saved', revision: 'updated' });
    expect((await first).status).toBe('saved');
    expect(control().remember).toHaveBeenCalledTimes(1);
  });

  it('invalidates a draft when the target or content changes and requires a new prepare', async () => {
    const { service, context, target, draft, confirmInput, control, bind, edit } = await setup();
    const pending = await draft('first text');
    const changed = await draft('edited text');
    expect((await service.confirm(context, confirmInput(pending))).status).not.toBe('saved');
    expect(control().remember).not.toHaveBeenCalled();
    expect((await service.confirm(context, confirmInput(changed))).status).toBe('saved');
    expect(control().remember).toHaveBeenCalledTimes(1);
    expect(control().remember.mock.calls[0][0]).toMatchObject({
      text: 'edited text',
      expectedRevision: 'revision',
    });

    edit('revision-2');
    const afterEdit = await draft('second text');
    expect((await service.confirm(context, confirmInput(afterEdit))).status).toBe('saved');

    const switched = await draft('third text');
    const nextTarget = await bind(context, { bank: 'bank-b' });
    const discovered = ok(await service.discover(context, agent));
    expect(discovered.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bindingId: target!.bindingId,
          defaultWrite: false,
          bindingVersion: target!.bindingVersion + 1,
        }),
        expect.objectContaining({
          bindingId: nextTarget.bindingId,
          defaultWrite: true,
          bindingVersion: 1,
        }),
      ]),
    );
    expect(
      (
        await service.confirm(context, {
          agentInstanceId: context.agentInstanceId,
          conversationId: context.conversationId,
          bindingId: nextTarget.bindingId,
          bindingVersion: nextTarget.bindingVersion,
          draftId: switched.draftId,
        })
      ).status,
    ).not.toBe('saved');
    expect((await service.confirm(context, confirmInput(switched))).status).not.toBe('saved');
    expect(control('bank-a').remember).toHaveBeenCalledTimes(2);
    expect(control('bank-b').remember).not.toHaveBeenCalled();
    expect(target!.bindingId).not.toBe(nextTarget.bindingId);
  });

  it('cancels without writing and invalidates in-flight previews and writes on revoke', async () => {
    const { service, context, draft, confirmInput, previewInput, target, control } = await setup();
    const pending = await draft();
    expect(
      (
        await service.cancel(context, {
          agentInstanceId: pending.agentInstanceId,
          conversationId: pending.conversationId,
          bindingId: pending.bindingId,
          bindingVersion: pending.bindingVersion,
          draftId: pending.draftId,
        })
      ).status,
    ).toBe('ok');
    expect((await service.confirm(context, confirmInput(pending))).status).not.toBe('saved');
    expect(control().remember).not.toHaveBeenCalled();

    const readGate = deferred<{ status: 'ok'; revision: string; items: MemoryProviderItem[] }>();
    control().search.mockImplementationOnce(() => readGate.promise);
    const readPromise = service.preview(context, previewInput!);
    await vi.waitFor(() => expect(control().search).toHaveBeenCalledTimes(1));
    expect(
      (
        await service.revoke(context, {
          agentInstanceId: target!.agentInstanceId,
          bindingId: target!.bindingId,
          bindingVersion: target!.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect((await readPromise).status).not.toBe('ok');
    readGate.resolve({
      status: 'ok',
      revision: 'revision',
      items: [{ id: 'late', text: 'late private text', truncated: false }],
    });
    await Promise.resolve();
    expect(control().remember).not.toHaveBeenCalled();

    const second = await setup();
    const pendingWrite = await second.draft();
    const writeGate = deferred<{ status: 'saved'; revision: string }>();
    second.control().remember.mockImplementationOnce(() => writeGate.promise);
    const writePromise = second.service.confirm(second.context, second.confirmInput(pendingWrite));
    await vi.waitFor(() => expect(second.control().remember).toHaveBeenCalledTimes(1));
    expect(
      (
        await second.service.revoke(second.context, {
          agentInstanceId: second.target!.agentInstanceId,
          bindingId: second.target!.bindingId,
          bindingVersion: second.target!.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect((await writePromise).status).toBe('unknown');
    writeGate.resolve({ status: 'saved', revision: 'updated' });
    await Promise.resolve();
    expect(second.control().remember).toHaveBeenCalledTimes(1);
    await expect(second.ref()).rejects.toThrow();
  });

  it('returns honest unknown outcomes after dispatch and never retries or switches targets', async () => {
    const outcomes = [
      { status: 'unknown' as const },
      { status: 'timeout' as const },
      { status: 'cancelled' as const },
      { status: 'saved' as const, revision: '' },
    ];
    for (const outcome of outcomes) {
      const { service, context, draft, confirmInput, control } = await setup();
      const pending = await draft();
      control().remember.mockResolvedValueOnce(outcome);
      expect((await service.confirm(context, confirmInput(pending))).status).toBe('unknown');
      expect(control().remember).toHaveBeenCalledTimes(1);
    }

    const { service, context, draft, confirmInput, control } = await setup();
    const pending = await draft();
    control().remember.mockRejectedValueOnce(new Error('adapter crashed after dispatch'));
    expect((await service.confirm(context, confirmInput(pending))).status).toBe('unknown');
    expect(control().remember).toHaveBeenCalledTimes(1);

    const known = await draft();
    control().remember.mockResolvedValueOnce({ status: 'conflict' });
    expect((await service.confirm(context, confirmInput(known))).status).toBe('conflict');
    expect(control().remember).toHaveBeenCalledTimes(2);

    const timedOut = await setup({ timeoutMs: 20 });
    const timeoutDraft = await timedOut.draft();
    timedOut.control().remember.mockImplementationOnce(() => new Promise<never>(() => undefined));
    expect(
      (await timedOut.service.confirm(timedOut.context, timedOut.confirmInput(timeoutDraft)))
        .status,
    ).toBe('unknown');
    expect(timedOut.control().remember).toHaveBeenCalledTimes(1);

    const probeTimeout = await setup({ timeoutMs: 20 });
    const probeDraft = await probeTimeout.draft();
    probeTimeout.control().probe.mockImplementationOnce(() => new Promise<never>(() => undefined));
    expect(
      (
        await probeTimeout.service.confirm(
          probeTimeout.context,
          probeTimeout.confirmInput(probeDraft),
        )
      ).status,
    ).toBe('timeout');
    expect(probeTimeout.control().remember).not.toHaveBeenCalled();
  });

  it('clears previews and drafts on generation change, cancellation and dispose', async () => {
    const { service, context, previewInput, ref, draft, confirmInput, generation, control } =
      await setup();
    const oldRef = await ref();
    const oldDraft = await draft();
    generation.abort();
    expect((await service.resolve(context, [oldRef]))[0].status).not.toBe('resolved');
    expect((await service.preview(context, previewInput!)).status).toBe('unavailable');
    expect((await service.confirm(context, confirmInput(oldDraft))).status).not.toBe('saved');
    expect(control().remember).not.toHaveBeenCalled();

    const second = await setup();
    const aborter = new AbortController();
    const abortedContext = { ...second.context, signal: aborter.signal };
    const pendingDraft = await second.draft();
    const previewGate = deferred<{ status: 'ok'; revision: string; items: MemoryProviderItem[] }>();
    second.control().search.mockImplementationOnce(() => previewGate.promise);
    const pendingPreview = second.service.preview(abortedContext, second.previewInput!);
    await vi.waitFor(() => expect(second.control().search).toHaveBeenCalledTimes(1));
    aborter.abort();
    expect(
      (await second.service.confirm(abortedContext, second.confirmInput(pendingDraft))).status,
    ).toBe('cancelled');
    expect((await pendingPreview).status).toBe('cancelled');
    expect(second.control().remember).not.toHaveBeenCalled();

    const third = await setup();
    const draftBeforeDispose = await third.draft();
    const refBeforeDispose = await third.ref();
    await third.service.dispose();
    expect((await third.service.resolve(third.context, [refBeforeDispose]))[0].status).not.toBe(
      'resolved',
    );
    expect(
      (await third.service.confirm(third.context, third.confirmInput(draftBeforeDispose))).status,
    ).not.toBe('saved');
    expect(third.control().remember).not.toHaveBeenCalled();
  });

  it('resolves and revalidates previews with run pinning and source revision checks', async () => {
    const { service, context, ref, edit } = await setup();
    const memoryRef = await ref();
    const resolved = await service.resolve(context, [memoryRef]);
    expect(resolved).toEqual([
      {
        ref: memoryRef,
        status: 'resolved',
        section: expect.objectContaining({
          category: 'memory',
          trust: 'memory',
          sensitivity: 'private',
          source: sourceId,
          content: 'Private note [reference]',
          truncated: false,
        }),
      },
    ]);
    const revalidated = await service.revalidate(context, resolved);
    expect(revalidated).toEqual(resolved);
    expect((await service.resolve({ ...context, runId: 'other' }, [memoryRef]))[0].status).toBe(
      'unauthorized',
    );
    expect(
      (await service.resolve({ ...context, conversationId: 'other' }, [memoryRef]))[0].status,
    ).toBe('unauthorized');
    expect(
      (await service.resolve({ ...context, identityId: 'guest' }, [memoryRef]))[0].status,
    ).toBe('unauthorized');

    edit('changed');
    expect((await service.revalidate(context, resolved))[0].status).toBe('conflict');

    const freshPreview = await setup();
    const changedRef = await freshPreview.ref();
    freshPreview.edit('changed');
    expect((await freshPreview.service.resolve(freshPreview.context, [changedRef]))[0].status).toBe(
      'conflict',
    );

    const fresh = await setup();
    const freshRef = await fresh.ref();
    fresh.expire();
    expect((await fresh.service.resolve(fresh.context, [freshRef]))[0].status).toBe('expired');

    const revoked = await setup();
    const revokedRef = await revoked.ref();
    await revoked.service.revoke(revoked.context, {
      agentInstanceId: revoked.target!.agentInstanceId,
      bindingId: revoked.target!.bindingId,
      bindingVersion: revoked.target!.bindingVersion,
    });
    expect((await revoked.service.resolve(revoked.context, [revokedRef]))[0].status).not.toBe(
      'resolved',
    );

    const generationChanged = await setup();
    const generationRef = await generationChanged.ref();
    generationChanged.generation.abort();
    expect(
      (await generationChanged.service.resolve(generationChanged.context, [generationRef]))[0]
        .status,
    ).not.toBe('resolved');

    expect((await service.resolve(context, ['mem_bad' as never]))[0].status).toBe('failed');
  });

  it('keeps preview bodies out of the durable binding store', async () => {
    const { service, context, previewInput, draft, confirmInput, storeState } = await setup();
    const preview = ok(await service.preview(context, previewInput!));
    expect(preview.items[0].text).toContain('Private note');
    const pending = await draft('durable write text');
    await service.confirm(context, confirmInput(pending));
    const stored = JSON.stringify(storeState.records.get(storeState.key(owner)));
    expect(stored).not.toContain('Private note');
    expect(stored).not.toContain('durable write text');
    expect(stored).not.toContain(preview.items[0].ref);
  });

  it('drains a durable commit during dispose before reporting completion', async () => {
    const entered = deferred();
    const release = deferred();
    let saved: readonly MemoryBindingRecord[] | undefined;
    const store: MemoryBindingStore = {
      async load() {
        return [];
      },
      async save(_owner, bindings, check) {
        check();
        entered.resolve();
        await release.promise;
        saved = structuredClone(bindings);
      },
    };
    const fixture = await setup({ store, bindTarget: false });
    const bindPromise = fixture.bind();
    await entered.promise;
    let disposed = false;
    const disposePromise = fixture.service.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    release.resolve();
    await disposePromise;
    expect(disposed).toBe(true);
    await expect(bindPromise).resolves.toMatchObject({
      agentInstanceId: 'work',
      bindingVersion: 1,
    });
    expect(saved).toHaveLength(1);
  });

  it('does not commit a binding when authorization is cancelled before the commit check', async () => {
    let saved: readonly MemoryBindingRecord[] = [];
    const entered = deferred();
    const release = deferred();
    const store: MemoryBindingStore = {
      async load() {
        return structuredClone(saved);
      },
      async save(_owner, bindings, check) {
        entered.resolve();
        await release.promise;
        check();
        saved = structuredClone(bindings);
      },
    };
    const fixture = await setup({ store, bindTarget: false });
    const aborter = new AbortController();
    const ctx = { ...fixture.context, signal: aborter.signal };
    const bindPromise = fixture.bind(ctx);
    await entered.promise;
    aborter.abort();
    release.resolve();
    await expect(bindPromise).rejects.toThrow('cancelled');
    expect(saved).toEqual([]);
  });

  it('drops pending selections, previews and drafts when a source with the same id is rebuilt', async () => {
    const {
      service,
      context,
      previewInput,
      draft,
      confirmInput,
      ref,
      select,
      control,
      rebuildSource,
    } = await setup();
    const oldRef = await ref();
    const pending = await draft();
    const selection = await select();
    const rebuilt = rebuildSource();
    expect(rebuilt.grantKey).not.toBe('installation-1');

    // The rebuilt source carries a new grant, so the old binding no longer matches.
    expect((await service.preview(context, previewInput!)).status).not.toBe('ok');
    expect((await service.resolve(context, [oldRef]))[0].status).not.toBe('resolved');
    expect((await service.confirm(context, confirmInput(pending))).status).not.toBe('saved');
    expect(
      (
        await service.bind(context, {
          agentInstanceId: context.agentInstanceId,
          sourceId,
          access: 'read_write',
          defaultWrite: true,
          input: { kind: 'selection', selectionId: selection.selectionId },
        })
      ).status,
    ).not.toBe('ok');
    expect(control().remember).not.toHaveBeenCalled();
  });

  it('refuses an expired selection instead of binding the destination', async () => {
    const { service, context, select, expire, control } = await setup({ bindTarget: false });
    const selection = await select();
    expire();
    expect(
      (
        await service.bind(context, {
          agentInstanceId: context.agentInstanceId,
          sourceId,
          access: 'read_write',
          defaultWrite: true,
          input: { kind: 'selection', selectionId: selection.selectionId },
        })
      ).status,
    ).toBe('expired');
    expect(control().remember).not.toHaveBeenCalled();
  });

  it('invalidates every pending preview when the grant is revoked', async () => {
    const { service, context, previewInput, target } = await setup();
    const first = ok(await service.preview(context, previewInput!));
    const second = ok(await service.preview(context, previewInput!));
    expect(first.items[0].ref).not.toBe(second.items[0].ref);
    expect((await service.resolve(context, [first.items[0].ref]))[0].status).toBe('resolved');
    expect((await service.resolve(context, [second.items[0].ref]))[0].status).toBe('resolved');

    expect(
      (
        await service.revoke(context, {
          agentInstanceId: target!.agentInstanceId,
          bindingId: target!.bindingId,
          bindingVersion: target!.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect((await service.resolve(context, [first.items[0].ref]))[0].status).not.toBe('resolved');
    expect((await service.resolve(context, [second.items[0].ref]))[0].status).not.toBe('resolved');
  });

  it('commits at most one change to the same grant', async () => {
    const { service, context, bind, storeState, control } = await setup();
    const target = await bind(context, { bank: 'bank-a' });
    const request = {
      agentInstanceId: context.agentInstanceId,
      sourceId,
      access: 'read_write' as const,
      defaultWrite: true,
      input: {
        kind: 'existing' as const,
        bindingId: target.bindingId,
        bindingVersion: target.bindingVersion,
      },
    };
    const results = await Promise.all([
      service.bind(context, request),
      service.bind(context, request),
    ]);
    expect(results.filter((result) => result.status === 'ok')).toHaveLength(1);
    expect(results.filter((result) => result.status !== 'ok')).toHaveLength(1);
    const stored = storeState.records.get(storeState.key(owner)) ?? [];
    expect(stored).toHaveLength(1);
    expect(stored[0].bindingVersion).toBe(target.bindingVersion + 1);
    expect(control().remember).not.toHaveBeenCalled();
  });
});
