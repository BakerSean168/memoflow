import { randomUUID } from 'node:crypto';
import {
  MemoryRequestSchemas,
  MemoryResultSchemas,
  MemorySelectionSchema,
  type MemoryFailure,
  type MemoryRequest,
  type MemoryResult,
  type MemorySelection,
} from '@memoflow/ai-contracts';
import type { MemoryCallContext } from '../application/ports/memory.port';
import {
  bindingSummary,
  MemoryBindingRecordSchema as BindingRecordSchema,
  sameDestination,
  type MemoryBindingRecord as Binding,
  type MemoryBindingSnapshot,
  type MemoryBindingStore,
  type MemoryDestination,
  type MemoryOwner,
  type MemorySource,
  type StagedText,
} from './memory-bindings';
import { checkResult, checkTime, lifetime, protect, reject, Temporary } from './memory-lifetime';
import type { MemoryScope } from './memory-scope';

/** A host-issued picker grant, pinned to the Agent and source that asked for it. */
interface Selection extends MemorySelection {
  agentKey?: string;
  agentInstanceId: string;
  sourceId: string;
  generation: AbortSignal;
  destination: Exclude<MemoryDestination, MemoryFailure>;
}

export interface MemoryBindingServiceOptions extends MemoryOwner {
  scope: MemoryScope;
  snapshot: MemoryBindingSnapshot;
  store: MemoryBindingStore;
}

/**
 * Binding submission for one Profile.
 *
 * This service owns the single binding snapshot and the single commit
 * coordinator: one writer per Profile, one snapshot replacement per commit and
 * one invalidation source for everything pinned to a binding. A commit
 * suspends every Agent that shares the destination, so pending selections,
 * previews and drafts never survive a rebind.
 */
export interface MemoryBindingService {
  /** Load the durable bindings of this Profile into the snapshot. */
  load(): Promise<void>;
  discover(
    context: MemoryCallContext,
    input: MemoryRequest<'discover'>,
  ): Promise<MemoryResult<'discover'>>;
  select(
    context: MemoryCallContext,
    input: MemoryRequest<'select'>,
  ): Promise<MemoryResult<'select'>>;
  bind(context: MemoryCallContext, request: MemoryRequest<'bind'>): Promise<MemoryResult<'bind'>>;
  revoke(
    context: MemoryCallContext,
    input: MemoryRequest<'revoke'>,
  ): Promise<MemoryResult<'revoke'>>;
  /** Release the pending selections of this Profile. */
  release(): void;
  /** Await the durable commit currently in flight. */
  drain(): Promise<void>;
}

export function createMemoryBindingService(
  options: MemoryBindingServiceOptions,
): MemoryBindingService {
  const { scope, snapshot, store } = options;
  const owner = { profileId: options.profileId, identityId: options.identityId };
  const selections = new Temporary<Selection>();
  let saving: Promise<void> | undefined;

  async function load() {
    const rows = (await store.load(owner)).map((row) => BindingRecordSchema.parse(row));
    snapshot.replace(rows);
  }

  /**
   * Publish one binding set. The store re-checks authorization at its atomic
   * commit point; a later cancellation must not turn that durable success into
   * a reported failure.
   */
  async function publish(
    context: MemoryCallContext,
    next: Binding[],
    binding: Binding,
    source?: MemorySource,
    staged?: StagedText,
  ) {
    if (saving) reject('conflict');
    const affected = new Set([context.agentInstanceId]);
    for (const row of snapshot.all())
      if (sameDestination(row, binding)) affected.add(row.agentInstanceId);
    const check = () => {
      scope.authorize(context, context.agentInstanceId);
      if (
        source &&
        (source.generation.aborted ||
          scope.catalog().get(binding.sourceId)?.generation !== source.generation)
      )
        reject('unauthorized');
    };
    check();
    for (const agent of affected) scope.suspend(agent);
    // Staged text creates the file inside the commit, never before; a failed
    // commit discards it so a refused binding leaves nothing behind.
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
      snapshot.replace(next);
    } finally {
      saving = undefined;
      for (const agent of affected) scope.resume(agent);
    }
  }

  async function discover(context: MemoryCallContext, input: MemoryRequest<'discover'>) {
    return protect(async () => {
      const { agentInstanceId } = MemoryRequestSchemas.discover.parse(input);
      scope.authorize(context, agentInstanceId);
      const sources = scope.catalog();
      return MemoryResultSchemas.discover.parse({
        status: 'ok',
        value: {
          sources: [...sources.values()].map((source) => source.descriptor),
          bindings: snapshot
            .forAgent(agentInstanceId)
            .filter((binding) => binding.agentKey === context.agentKey)
            .map((binding) => {
              const source = sources.get(binding.sourceId);
              return bindingSummary(
                binding,
                !source
                  ? 'unavailable'
                  : source.grantKey === binding.grantKey
                    ? 'active'
                    : 'unauthorized',
              );
            }),
        },
      });
    });
  }

  async function select(context: MemoryCallContext, input: MemoryRequest<'select'>) {
    return protect(async () => {
      const { agentInstanceId, sourceId } = MemoryRequestSchemas.select.parse(input);
      scope.authorize(context, agentInstanceId);
      const operation = scope.begin(context, sourceId, undefined, true);
      const { source, generation, signal } = operation;
      if (source.descriptor.kind === 'text' || !source.select) reject('unavailable');
      const selected = checkResult(
        await operation.call(() => source.select!({ ...context, signal })),
      );
      const destination = { ...selected };
      const value = MemorySelectionSchema.parse({
        selectionId: randomUUID(),
        displayName: destination.displayName,
        ...lifetime(scope.now()),
      });
      selections.put(
        value.selectionId,
        {
          ...value,
          sourceId,
          agentInstanceId,
          agentKey: context.agentKey,
          generation,
          destination,
        },
        operation.valid,
      );
      return { status: 'ok' as const, value };
    });
  }

  async function bind(context: MemoryCallContext, request: MemoryRequest<'bind'>) {
    return protect(async () => {
      const { agentInstanceId, input, sourceId, access, defaultWrite } =
        MemoryRequestSchemas.bind.parse(request);
      scope.authorize(context, agentInstanceId);
      const operation = scope.begin(context, sourceId);
      const { source, generation } = operation;
      if (access === 'read_write' && !source.descriptor.capabilities.remember)
        reject('unavailable');
      let staged: StagedText | undefined;
      let destination: Pick<Binding, 'displayName' | 'destinationRef' | 'access'>;
      if (input.kind === 'selection') {
        const selected = selections.get(input.selectionId);
        if (
          selected.agentInstanceId !== agentInstanceId ||
          selected.agentKey !== context.agentKey ||
          selected.sourceId !== sourceId ||
          selected.generation !== generation
        )
          reject('unauthorized');
        checkTime(selected, scope.now());
        selections.delete(input.selectionId);
        const { validate } = selected.destination;
        if (validate) {
          checkResult(await operation.call(() => validate(operation.signal)));
          checkTime(selected, scope.now());
        }
        destination = selected.destination;
      } else if (input.kind === 'text') {
        if (source.descriptor.kind !== 'text' || !source.stageText) reject('unavailable');
        staged = source.stageText(input.text);
        destination = staged;
      } else {
        const existing = scope.binding(context, input);
        if (existing.sourceId !== sourceId || existing.grantKey !== source.grantKey)
          reject('unauthorized');
        destination = existing;
      }
      if (access === 'read_write' && destination.access !== 'read_write') reject('unauthorized');
      const row = BindingRecordSchema.parse({
        agentKey: context.agentKey,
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
      const retained = snapshot
        .all()
        .filter(
          (candidate) =>
            candidate.agentInstanceId !== agentInstanceId ||
            candidate.agentKey === context.agentKey,
        );
      const existing = retained.find(
        (candidate) =>
          candidate.agentInstanceId === agentInstanceId && sameDestination(candidate, row),
      );
      if (existing) {
        row.bindingId = existing.bindingId;
        row.bindingVersion = existing.bindingVersion + 1;
      }
      const next = retained
        .filter((candidate) => candidate !== existing)
        .map((candidate) =>
          defaultWrite && candidate.agentInstanceId === agentInstanceId && candidate.defaultWrite
            ? { ...candidate, defaultWrite: false, bindingVersion: candidate.bindingVersion + 1 }
            : candidate,
        );
      next.push(row);
      if (next.filter((candidate) => candidate.agentInstanceId === agentInstanceId).length > 100)
        reject('conflict');
      operation.check();
      await publish(context, next, row, source, staged);
      return { status: 'ok' as const, value: bindingSummary(row, 'active') };
    });
  }

  async function revoke(context: MemoryCallContext, input: MemoryRequest<'revoke'>) {
    return protect(async () => {
      const request = MemoryRequestSchemas.revoke.parse(input);
      scope.authorize(context, request.agentInstanceId);
      const binding = scope.binding(context, request);
      await publish(
        context,
        snapshot.all().filter((candidate) => candidate !== binding),
        binding,
      );
      return { status: 'ok' as const, value: null };
    });
  }

  return {
    load,
    discover,
    select,
    bind,
    revoke,
    release: () => selections.release(),
    drain: async () => {
      await saving?.catch(() => undefined);
    },
  };
}
