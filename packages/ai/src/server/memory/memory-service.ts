import { randomUUID } from 'node:crypto';
import {
  MEMORY_MAX_ITEMS,
  MEMORY_MAX_TEXT_CHARS,
  MemoryCapabilitiesSchema,
  MemoryFailureSchema,
  MemoryPreviewSchema,
  MemoryRefsSchema,
  MemoryRequestSchemas,
  MemoryResultSchemas,
  MemorySelectionSchema,
  MemorySourceDescriptorSchema,
  MemoryWriteDraftSchema,
  type MemoryBindingSummary,
  type MemoryContextSection,
  type MemoryFailure,
  type MemoryRef,
  type MemoryRequest,
  type MemorySelection,
  type MemoryWriteDraft,
} from '@memoflow/ai-contracts';
import type {
  MemoryCallContext,
  MemoryProviderPort,
  MemoryServicePort,
  MemoryTurnContext,
  MemoryTurnItem,
  MemoryTurnPort,
} from '../application/ports/memory.port';
import {
  MemoryBindingRecordSchema as BindingRecordSchema,
  type MemoryBindingRecord as Binding,
  type MemoryDestination,
  type MemoryServiceOptions,
  type MemorySource,
  type StagedText,
} from './memory-bindings';
import {
  checkResult,
  checkTime,
  failure,
  invoke,
  lifetime,
  reject,
  Temporary,
  type Lifetime,
} from './memory-lifetime';

export { MemoryBindingRecordSchema } from './memory-bindings';
export type {
  MemoryBindingRecord,
  MemoryBindingStore,
  MemoryDestination,
  MemoryOwner,
  MemoryServiceOptions,
  MemorySource,
} from './memory-bindings';

type Selection = MemorySelection & {
  agentKey?: string;
  agentInstanceId: string;
  sourceId: string;
  generation: AbortSignal;
  destination: Exclude<MemoryDestination, MemoryFailure>;
};
interface Snapshot extends Lifetime {
  binding: Binding;
  conversationId: string;
  generation: AbortSignal;
  revision: string;
}
interface Preview extends Snapshot {
  operation: 'search' | 'get';
  section: MemoryContextSection;
  runId?: string;
}
interface Draft extends Snapshot {
  value: MemoryWriteDraft;
}
type Target = Pick<Binding, 'bindingId' | 'bindingVersion'>;
type Operation = 'search' | 'get' | 'remember';

function summary(binding: Binding, state: MemoryBindingSummary['state']): MemoryBindingSummary {
  const {
    agentInstanceId,
    bindingId,
    bindingVersion,
    access,
    defaultWrite,
    sourceId,
    displayName,
  } = binding;
  return {
    agentInstanceId,
    bindingId,
    bindingVersion,
    access,
    defaultWrite,
    sourceId,
    displayName,
    state,
  };
}

function sameDestination(a: Binding, b: Binding) {
  return (
    a.sourceId === b.sourceId && a.grantKey === b.grantKey && a.destinationRef === b.destinationRef
  );
}

function draftKey(agent: string, conversationId: string) {
  return JSON.stringify([agent, conversationId]);
}

async function protect<T>(run: () => Promise<T>): Promise<T | MemoryFailure> {
  try {
    return await run();
  } catch (error) {
    return failure(error);
  }
}

export interface MemoryService extends MemoryServicePort, MemoryTurnPort {
  /** Invalidate synchronously, then drain any durable binding commit before re-opening. */
  dispose(): Promise<void>;
}

export async function createMemoryService(options: MemoryServiceOptions): Promise<MemoryService> {
  const { profileId, identityId, store, now = Date.now, timeoutMs = 15_000 } = options;
  const owner = { profileId, identityId };
  let bindings = (await store.load(owner)).map((row) => BindingRecordSchema.parse(row));
  const lifetimeController = new AbortController();
  const agents = new Map<string, AbortController>();
  const selections = new Temporary<Selection>();
  const previews = new Temporary<Preview>();
  const drafts = new Temporary<Lifetime & { draft?: Draft }>();
  const changing = new Set<string>();
  let saving: Promise<void> | undefined;

  function authorize(ctx: MemoryCallContext, agent: string, conversationId?: string) {
    if (ctx.signal.aborted) reject('cancelled');
    if (
      lifetimeController.signal.aborted ||
      ctx.profileId !== profileId ||
      ctx.identityId !== identityId ||
      ctx.agentInstanceId !== agent ||
      !options.isCurrent(ctx, conversationId)
    )
      reject('unauthorized');
  }

  function find(ctx: MemoryCallContext, target: Target) {
    const row = bindings.find(
      (b) =>
        b.agentInstanceId === ctx.agentInstanceId &&
        b.agentKey === ctx.agentKey &&
        b.bindingId === target.bindingId,
    );
    if (!row) reject('unauthorized');
    if (row.bindingVersion !== target.bindingVersion) reject('conflict');
    return row;
  }

  function catalog() {
    const sources = new Map<string, MemorySource>();
    for (const source of options.sources()) {
      if (source.generation.aborted) continue;
      const { sourceId } = MemorySourceDescriptorSchema.parse(source.descriptor);
      if (sources.has(sourceId)) reject('conflict');
      sources.set(sourceId, source);
    }
    return sources;
  }

  function begin(
    ctx: MemoryCallContext,
    sourceId: string,
    conversationId?: string,
    picker = false,
  ) {
    const agent = ctx.agentInstanceId;
    const source = catalog().get(sourceId) ?? reject('unavailable');
    const { generation, grantKey } = source;
    const epoch = agents.get(agent) ?? new AbortController();
    agents.set(agent, epoch);
    const valid = AbortSignal.any([
      ctx.signal,
      lifetimeController.signal,
      generation,
      epoch.signal,
    ]);
    // Native pickers wait for a user gesture. Only provider I/O has the short timeout.
    const signal = picker ? valid : AbortSignal.any([valid, AbortSignal.timeout(timeoutMs)]);
    function check() {
      authorize(ctx, agent, conversationId);
      const active = catalog().get(sourceId);
      if (
        valid.aborted ||
        changing.has(agent) ||
        active?.generation !== generation ||
        active.grantKey !== grantKey
      )
        reject('unauthorized');
      if (signal.aborted) reject('timeout');
    }
    check();
    return {
      source,
      generation,
      signal,
      valid,
      check,
      call: <T>(fn: () => T | Promise<T>) => invoke(signal, check, fn),
    };
  }

  function access(
    ctx: MemoryCallContext,
    binding: Binding,
    conversationId: string,
    operation: Operation,
    snapshot?: Snapshot,
  ) {
    const scope = begin(ctx, binding.sourceId, conversationId);
    const { source, generation, signal, call } = scope;
    function check() {
      scope.check();
      if (find(ctx, binding) !== binding || binding.grantKey !== source.grantKey)
        reject('unauthorized');
      if (operation === 'remember' && binding.access !== 'read_write') reject('unauthorized');
      if (!source.descriptor.capabilities[operation]) reject('unavailable');
      if (snapshot) {
        checkTime(snapshot, now());
        if (
          snapshot.generation !== generation ||
          snapshot.binding !== binding ||
          snapshot.conversationId !== conversationId
        )
          reject('unauthorized');
      }
    }
    check();
    async function probe() {
      const provider = await call(() => source.open(binding.destinationRef, signal));
      check();
      const result = checkResult(await call(() => provider.probe(signal)));
      check();
      if (!MemoryCapabilitiesSchema.parse(result.capabilities)[operation] || !provider[operation])
        reject('unavailable');
      if (!result.revision || typeof result.revision !== 'string') reject('failed');
      if (snapshot && result.revision !== snapshot.revision) reject('conflict');
      return { provider, revision: result.revision };
    }
    return { ...scope, check, probe };
  }

  // Abort affected operations before yielding to storage, including drafts on another
  // Agent whose displayed audience would change. Reject conflicting concurrent edits.
  async function publish(
    ctx: MemoryCallContext,
    next: Binding[],
    binding: Binding,
    source?: MemorySource,
    staged?: StagedText,
  ) {
    if (saving) reject('conflict');
    const affected = new Set([ctx.agentInstanceId]);
    for (const row of bindings)
      if (sameDestination(row, binding)) affected.add(row.agentInstanceId);
    const check = () => {
      authorize(ctx, ctx.agentInstanceId);
      if (
        source &&
        (source.generation.aborted ||
          catalog().get(binding.sourceId)?.generation !== source.generation)
      )
        reject('unauthorized');
    };
    check();
    for (const agent of affected) {
      changing.add(agent);
      agents.get(agent)?.abort();
      agents.delete(agent);
    }
    async function commit() {
      try {
        if (staged) await staged.write();
        check();
        await store.save(owner, next, check);
      } catch (error) {
        await staged?.discard();
        throw error;
      }
    }
    try {
      saving = commit();
      await saving;
      // The store checked authorization at its atomic commit point. A later
      // cancellation must not turn that durable success into a reported failure.
      bindings = next;
    } finally {
      saving = undefined;
      changing.clear();
    }
  }

  const service: MemoryServicePort = {
    discover: (ctx, input) =>
      protect(async () => {
        const { agentInstanceId } = MemoryRequestSchemas.discover.parse(input);
        authorize(ctx, agentInstanceId);
        const sources = catalog();
        return MemoryResultSchemas.discover.parse({
          status: 'ok',
          value: {
            sources: [...sources.values()].map((s) => s.descriptor),
            bindings: bindings
              .filter((b) => b.agentInstanceId === agentInstanceId && b.agentKey === ctx.agentKey)
              .map((b) => {
                const source = sources.get(b.sourceId);
                return summary(
                  b,
                  !source
                    ? 'unavailable'
                    : source.grantKey === b.grantKey
                      ? 'active'
                      : 'unauthorized',
                );
              }),
          },
        });
      }),

    select: (ctx, input) =>
      protect(async () => {
        const { agentInstanceId, sourceId } = MemoryRequestSchemas.select.parse(input);
        authorize(ctx, agentInstanceId);
        const scope = begin(ctx, sourceId, undefined, true);
        const { source, generation, signal } = scope;
        if (source.descriptor.kind === 'text' || !source.select) reject('unavailable');
        const selected = checkResult(await scope.call(() => source.select!({ ...ctx, signal })));
        const destination = { ...selected };
        const value = MemorySelectionSchema.parse({
          selectionId: randomUUID(),
          displayName: destination.displayName,
          ...lifetime(now()),
        });
        selections.put(
          value.selectionId,
          { ...value, sourceId, agentInstanceId, agentKey: ctx.agentKey, generation, destination },
          scope.valid,
        );
        return { status: 'ok' as const, value };
      }),

    bind: (ctx, request) =>
      protect(async () => {
        const { agentInstanceId, input, sourceId, access, defaultWrite } =
          MemoryRequestSchemas.bind.parse(request);
        authorize(ctx, agentInstanceId);
        const scope = begin(ctx, sourceId);
        const { source, generation } = scope;
        if (access === 'read_write' && !source.descriptor.capabilities.remember)
          reject('unavailable');
        let staged: StagedText | undefined;
        let destination: Pick<Binding, 'displayName' | 'destinationRef' | 'access'>;
        if (input.kind === 'selection') {
          const selected = selections.get(input.selectionId);
          if (
            selected.agentInstanceId !== agentInstanceId ||
            selected.agentKey !== ctx.agentKey ||
            selected.sourceId !== sourceId ||
            selected.generation !== generation
          )
            reject('unauthorized');
          checkTime(selected, now());
          selections.delete(input.selectionId);
          const { validate } = selected.destination;
          if (validate) {
            checkResult(await scope.call(() => validate(scope.signal)));
            checkTime(selected, now());
          }
          destination = selected.destination;
        } else if (input.kind === 'text') {
          if (source.descriptor.kind !== 'text' || !source.stageText) reject('unavailable');
          staged = source.stageText(input.text);
          destination = staged;
        } else {
          const existing = find(ctx, input);
          if (existing.sourceId !== sourceId || existing.grantKey !== source.grantKey)
            reject('unauthorized');
          destination = existing;
        }
        if (access === 'read_write' && destination.access !== 'read_write') reject('unauthorized');
        const row = BindingRecordSchema.parse({
          agentKey: ctx.agentKey,
          agentInstanceId,
          sourceId,
          access,
          defaultWrite,
          grantKey: source.grantKey,
          displayName: destination.displayName,
          destinationRef: destination.destinationRef,
          bindingId: randomUUID(),
          bindingVersion: 1,
        });
        // Retire grants for previous instances only when a new binding commits.
        const retained = bindings.filter(
          (b) => b.agentInstanceId !== agentInstanceId || b.agentKey === ctx.agentKey,
        );
        const existing = retained.find(
          (b) => b.agentInstanceId === agentInstanceId && sameDestination(b, row),
        );
        if (existing) {
          row.bindingId = existing.bindingId;
          row.bindingVersion = existing.bindingVersion + 1;
        }
        const next = retained
          .filter((b) => b !== existing)
          .map((b) =>
            defaultWrite && b.agentInstanceId === agentInstanceId && b.defaultWrite
              ? { ...b, defaultWrite: false, bindingVersion: b.bindingVersion + 1 }
              : b,
          );
        next.push(row);
        if (next.filter((b) => b.agentInstanceId === agentInstanceId).length > 100)
          reject('conflict');
        scope.check();
        await publish(ctx, next, row, source, staged);
        return { status: 'ok' as const, value: summary(row, 'active') };
      }),

    revoke: (ctx, input) =>
      protect(async () => {
        const request = MemoryRequestSchemas.revoke.parse(input);
        authorize(ctx, request.agentInstanceId);
        const binding = find(ctx, request);
        await publish(
          ctx,
          bindings.filter((b) => b !== binding),
          binding,
        );
        return { status: 'ok' as const, value: null };
      }),

    preview: (ctx, input) =>
      protect(async () => {
        const request = MemoryRequestSchemas.preview.parse(input);
        const { agentInstanceId, conversationId, bindingId, bindingVersion, operation } = request;
        authorize(ctx, agentInstanceId, conversationId);
        const binding = find(ctx, request);
        const scope = access(ctx, binding, conversationId, operation);
        const { provider, revision } = await scope.probe();
        const options = {
          signal: scope.signal,
          limit: MEMORY_MAX_ITEMS,
          maxChars: MEMORY_MAX_TEXT_CHARS,
        };
        const read = checkResult(
          await scope.call(() =>
            request.operation === 'get'
              ? provider.get!(options)
              : provider.search!({ ...options, query: request.query }),
          ),
        );
        scope.check();
        if (read.revision !== revision) reject('conflict');
        if (read.items.length > MEMORY_MAX_ITEMS) reject('failed');
        const time = lifetime(now());
        const value = MemoryPreviewSchema.parse({
          ...time,
          agentInstanceId,
          conversationId,
          bindingId,
          bindingVersion,
          sourceId: binding.sourceId,
          items: read.items.map(({ text, truncated }) => ({
            ref: 'mem_' + randomUUID(),
            text,
            truncated,
            tokenCount: Math.ceil(Buffer.byteLength(text, 'utf8') / 4),
          })),
        });
        for (const item of value.items) {
          previews.put(
            item.ref,
            {
              ...time,
              binding,
              conversationId,
              revision,
              generation: scope.generation,
              operation,
              section: {
                id: randomUUID(),
                category: 'memory',
                source: binding.sourceId,
                trust: 'memory',
                sensitivity: 'private',
                provenance: { kind: 'memory' },
                tokenBudget: item.tokenCount,
                tokenCount: item.tokenCount,
                truncated: item.truncated,
                content: item.text,
              },
            },
            scope.valid,
          );
        }
        return { status: 'ok' as const, value };
      }),

    prepare: (ctx, input) =>
      protect(async () => {
        const { agentInstanceId, conversationId, bindingId, bindingVersion, text } =
          MemoryRequestSchemas.prepare.parse(input);
        authorize(ctx, agentInstanceId, conversationId);
        const binding = find(ctx, { bindingId, bindingVersion });
        const scope = access(ctx, binding, conversationId, 'remember');
        const key = draftKey(agentInstanceId, conversationId);
        drafts.delete(key);
        const pending = { ...lifetime(now()) };
        drafts.put(key, pending, scope.valid);
        const { revision } = await scope.probe();
        scope.check();
        if (drafts.get(key) !== pending) reject('conflict');
        const time = lifetime(now());
        const value = MemoryWriteDraftSchema.parse({
          ...time,
          agentInstanceId,
          conversationId,
          bindingId,
          bindingVersion,
          text,
          draftId: randomUUID(),
          scope: 'profile',
          displayName: binding.displayName,
          sourceId: binding.sourceId,
          accessibleAgentInstanceIds: bindings
            .filter((b) => sameDestination(b, binding))
            .map((b) => b.agentInstanceId),
        });
        drafts.put(
          key,
          {
            ...time,
            draft: {
              ...time,
              binding,
              conversationId,
              generation: scope.generation,
              revision,
              value,
            },
          },
          scope.valid,
        );
        return { status: 'ok' as const, value: structuredClone(value) };
      }),

    cancel: (ctx, input) =>
      protect(async () => {
        consume(ctx, MemoryRequestSchemas.cancel.parse(input));
        return { status: 'ok' as const, value: null };
      }),

    confirm: (ctx, input) =>
      protect(async () => {
        const draft = consume(ctx, MemoryRequestSchemas.confirm.parse(input));
        const { binding, conversationId, revision, value } = draft;
        const scope = access(ctx, binding, conversationId, 'remember', draft);
        const { provider } = await scope.probe();
        if (ctx.verifyWriteScope && !(await scope.call(ctx.verifyWriteScope)))
          reject('unauthorized');
        scope.check();
        // Nothing after dispatch may imply rollback when the adapter loses the outcome.
        try {
          const result = await scope.call(() =>
            provider.remember!({
              signal: scope.signal,
              draftId: value.draftId,
              text: value.text,
              expectedRevision: revision,
            }),
          );
          scope.check();
          if (result.status === 'saved' && typeof result.revision === 'string' && result.revision) {
            const { bindingId, bindingVersion, sourceId } = binding;
            return { status: 'saved' as const, bindingId, bindingVersion, sourceId };
          }
          const known = MemoryFailureSchema.safeParse(result);
          if (known.success && known.data.status !== 'timeout' && known.data.status !== 'cancelled')
            return known.data;
        } catch {
          // The write may have committed, even if the provider ignored cancellation.
        }
        return { status: 'unknown' as const };
      }),
  };

  function consume(ctx: MemoryCallContext, request: MemoryRequest<'confirm'>) {
    const { agentInstanceId, conversationId, draftId } = request;
    authorize(ctx, agentInstanceId, conversationId);
    const key = draftKey(agentInstanceId, conversationId);
    const binding = find(ctx, request);
    const draft = drafts.get(key).draft;
    if (!draft || draft.value.draftId !== draftId || draft.binding !== binding)
      reject('unauthorized');
    drafts.delete(key);
    checkTime(draft, now());
    return draft;
  }

  async function turn(
    ctx: MemoryTurnContext,
    refs: readonly MemoryRef[],
    previous?: readonly MemoryTurnItem[],
  ) {
    if (!MemoryRefsSchema.safeParse(refs).success || !ctx.runId.trim()) {
      return refs.map((ref) => ({ ref, status: 'failed' as const }));
    }
    // Pin before the first await. Do a final synchronous pass for the whole batch:
    // a fast probe may have lost its grant while another destination was pending.
    const checks = new Map<Binding, Promise<{ provider: MemoryProviderPort; revision: string }>>();
    const outcomes = await Promise.all(
      refs.map(async (ref, index): Promise<() => MemoryTurnItem> => {
        const prior = previous?.[index];
        if (prior && prior.status !== 'resolved') return () => ({ ref, status: prior.status });
        try {
          authorize(ctx, ctx.agentInstanceId, ctx.conversationId);
          const preview = previews.get(ref);
          const { binding, operation } = preview;
          const scope = access(ctx, binding, ctx.conversationId, operation, preview);
          if (previous ? preview.runId !== ctx.runId : preview.runId !== undefined)
            reject('unauthorized');
          preview.runId = ctx.runId;
          let probe = checks.get(binding);
          if (!probe) {
            probe = scope.probe();
            checks.set(binding, probe);
          }
          const { revision, provider } = await probe;
          if (revision !== preview.revision || !provider[operation]) reject('conflict');
          return () => {
            scope.check();
            if (previews.get(ref) !== preview) reject('expired');
            return { ref, status: 'resolved', section: structuredClone(preview.section) };
          };
        } catch (error) {
          return () => ({ ref, ...failure(error) });
        }
      }),
    );
    return outcomes.map((outcome, index): MemoryTurnItem => {
      try {
        return outcome();
      } catch (error) {
        return { ref: refs[index], ...failure(error) };
      }
    });
  }

  return {
    ...service,
    resolve: (ctx, refs) => turn(ctx, refs),
    revalidate: (ctx, items) =>
      turn(
        ctx,
        items.map((item) => item.ref),
        items,
      ),
    async dispose() {
      lifetimeController.abort();
      for (const controller of agents.values()) controller.abort();
      agents.clear();
      await saving?.catch(() => undefined);
    },
  };
}
