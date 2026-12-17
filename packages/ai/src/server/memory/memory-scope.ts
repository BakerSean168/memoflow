import { MemoryCapabilitiesSchema, MemorySourceDescriptorSchema } from '@memoflow/ai-contracts';
import type { MemoryCallContext, MemoryProviderPort } from '../application/ports/memory.port';
import type {
  MemoryBindingRecord,
  MemoryBindingSnapshot,
  MemoryOwner,
  MemorySource,
} from './memory-bindings';
import { checkResult, checkTime, invoke, reject, type Lifetime } from './memory-lifetime';

export type MemoryOperation = 'search' | 'get' | 'remember';

/** One binding of one Agent, addressed by its public identity. */
export interface MemoryTarget {
  readonly bindingId: string;
  readonly bindingVersion: number;
}

/**
 * One binding pinned to the moment a preview or a draft was built: the exact
 * record, conversation, source generation and destination revision. A snapshot
 * is only usable while all four still match.
 */
export interface MemorySnapshot extends Lifetime {
  readonly binding: MemoryBindingRecord;
  readonly conversationId: string;
  readonly generation: AbortSignal;
  readonly revision: string;
}

/**
 * Scope of one operation against one source. `valid` carries every invalidation
 * of this Profile — request cancellation, Profile dispose, source rebuild and
 * Agent epoch — while `signal` adds the provider timeout for adapter I/O.
 */
export interface MemoryOperationScope {
  readonly source: MemorySource;
  readonly generation: AbortSignal;
  readonly valid: AbortSignal;
  readonly signal: AbortSignal;
  check(): void;
  call<T>(fn: () => T | Promise<T>): Promise<T>;
}

/** Operation scope bound to one binding, with the destination probe. */
export interface MemoryAccessScope extends MemoryOperationScope {
  check(): void;
  probe(): Promise<{ provider: MemoryProviderPort; revision: string }>;
}

export interface MemoryScopeOptions extends MemoryOwner {
  sources(): readonly MemorySource[];
  isCurrent(context: MemoryCallContext, conversationId?: string): boolean;
  snapshot: MemoryBindingSnapshot;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Authorization recheck and the one invalidation source of a Profile.
 *
 * Every collaborator asks this scope instead of re-implementing owner, Agent,
 * conversation, generation and grant checks. It also owns the Agent epochs:
 * a binding commit suspends one Agent, which drops every pending selection,
 * preview and draft of that Agent and blocks new work until the commit settles.
 */
export interface MemoryScope {
  /** The injected authorization clock. Every lifetime decision uses it. */
  now(): number;
  /** Owner, Profile, Agent and conversation checks for the current call. */
  authorize(context: MemoryCallContext, agent: string, conversationId?: string): void;
  /** Live sources of this Profile. A rebuilt source id is a conflict. */
  catalog(): Map<string, MemorySource>;
  /** The current binding of one Agent. A missing or stale version is refused. */
  binding(context: MemoryCallContext, target: MemoryTarget): MemoryBindingRecord;
  /** Operation scope for one source. */
  begin(
    context: MemoryCallContext,
    sourceId: string,
    conversationId?: string,
    picker?: boolean,
  ): MemoryOperationScope;
  /** Operation scope bound to one binding, with the destination probe. */
  access(
    context: MemoryCallContext,
    binding: MemoryBindingRecord,
    conversationId: string,
    operation: MemoryOperation,
    snapshot?: MemorySnapshot,
  ): MemoryAccessScope;
  /** Invalidate pending work of one Agent and block new work until it settles. */
  suspend(agent: string): void;
  /** Release the suspension of one Agent after its commit settled. */
  resume(agent: string): void;
  /** Invalidate every pending value and listener of this Profile. */
  dispose(): void;
}

export function createMemoryScope(options: MemoryScopeOptions): MemoryScope {
  const { profileId, identityId, snapshot, now = Date.now, timeoutMs = 15_000 } = options;
  const lifetimeController = new AbortController();
  const epochs = new Map<string, AbortController>();
  const suspended = new Set<string>();

  function authorize(context: MemoryCallContext, agent: string, conversationId?: string) {
    if (context.signal.aborted) reject('cancelled');
    if (
      lifetimeController.signal.aborted ||
      context.profileId !== profileId ||
      context.identityId !== identityId ||
      context.agentInstanceId !== agent ||
      !options.isCurrent(context, conversationId)
    )
      reject('unauthorized');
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

  function binding(context: MemoryCallContext, target: MemoryTarget) {
    const row = snapshot.find(context.agentInstanceId, target.bindingId);
    // Slugs are reusable: a grant belongs to one installation of an Agent.
    if (!row || row.agentKey !== context.agentKey) reject('unauthorized');
    if (row.bindingVersion !== target.bindingVersion) reject('conflict');
    return row;
  }

  function begin(
    context: MemoryCallContext,
    sourceId: string,
    conversationId?: string,
    picker = false,
  ): MemoryOperationScope {
    const agent = context.agentInstanceId;
    const source = catalog().get(sourceId) ?? reject('unavailable');
    const { generation, grantKey } = source;
    const epoch = epochs.get(agent) ?? new AbortController();
    epochs.set(agent, epoch);
    const valid = AbortSignal.any([
      context.signal,
      lifetimeController.signal,
      generation,
      epoch.signal,
    ]);
    // Native pickers wait for a user gesture. Only provider I/O has the short timeout.
    const signal = picker ? valid : AbortSignal.any([valid, AbortSignal.timeout(timeoutMs)]);
    function check() {
      authorize(context, agent, conversationId);
      const active = catalog().get(sourceId);
      if (
        valid.aborted ||
        suspended.has(agent) ||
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
      valid,
      signal,
      check,
      call: <T>(fn: () => T | Promise<T>) => invoke(signal, check, fn),
    };
  }

  function access(
    context: MemoryCallContext,
    record: MemoryBindingRecord,
    conversationId: string,
    operation: MemoryOperation,
    pinned?: MemorySnapshot,
  ): MemoryAccessScope {
    const scope = begin(context, record.sourceId, conversationId);
    const { source, generation, signal, call } = scope;
    function check() {
      scope.check();
      if (binding(context, record) !== record || record.grantKey !== source.grantKey)
        reject('unauthorized');
      if (operation === 'remember' && record.access !== 'read_write') reject('unauthorized');
      if (!source.descriptor.capabilities[operation]) reject('unavailable');
      if (pinned) {
        checkTime(pinned, now());
        if (
          pinned.generation !== generation ||
          pinned.binding !== record ||
          pinned.conversationId !== conversationId
        )
          reject('unauthorized');
      }
    }
    check();
    async function probe() {
      const provider = await call(() => source.open(record.destinationRef, signal));
      check();
      const result = checkResult(await call(() => provider.probe(signal)));
      check();
      if (!MemoryCapabilitiesSchema.parse(result.capabilities)[operation] || !provider[operation])
        reject('unavailable');
      if (!result.revision || typeof result.revision !== 'string') reject('failed');
      if (pinned && result.revision !== pinned.revision) reject('conflict');
      return { provider, revision: result.revision };
    }
    return { ...scope, check, probe };
  }

  function suspend(agent: string) {
    suspended.add(agent);
    epochs.get(agent)?.abort();
    epochs.delete(agent);
  }

  function resume(agent: string) {
    suspended.delete(agent);
  }

  function dispose() {
    lifetimeController.abort();
    for (const controller of epochs.values()) controller.abort();
    epochs.clear();
    suspended.clear();
  }

  return { now: () => now(), authorize, catalog, binding, begin, access, suspend, resume, dispose };
}
