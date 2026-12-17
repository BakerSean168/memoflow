import { randomUUID } from 'node:crypto';
import {
  MemoryFailureSchema,
  MemoryRequestSchemas,
  MemoryWriteDraftSchema,
  type MemoryRequest,
  type MemoryResult,
  type MemoryWriteDraft,
} from '@memoflow/ai-contracts';
import type { MemoryCallContext } from '../application/ports/memory.port';
import { sameDestination, type MemoryBindingSnapshot } from './memory-bindings';
import { checkTime, lifetime, protect, reject, Temporary, type Lifetime } from './memory-lifetime';
import type { MemoryScope, MemorySnapshot } from './memory-scope';

/** One prepared write, pinned to the binding and destination revision it was built on. */
export interface MemoryDraftRecord extends MemorySnapshot {
  value: MemoryWriteDraft;
}

interface DraftSlot extends Lifetime {
  draft?: MemoryDraftRecord;
}

export interface MemoryDraftServiceOptions {
  scope: MemoryScope;
  snapshot: MemoryBindingSnapshot;
}

/**
 * Prepared writes and the confirmed write.
 *
 * A draft is consumed exactly once: the first confirm or cancel takes it, a
 * second one finds nothing. Editing the body or the target replaces the draft
 * and needs a new prepare. Once the write is dispatched the outcome is
 * reported as it is — `unknown` when the adapter lost the answer — and never
 * retried or redirected to another target.
 */
export interface MemoryDraftService {
  prepare(
    context: MemoryCallContext,
    input: MemoryRequest<'prepare'>,
  ): Promise<MemoryResult<'prepare'>>;
  confirm(
    context: MemoryCallContext,
    input: MemoryRequest<'confirm'>,
  ): Promise<MemoryResult<'confirm'>>;
  cancel(
    context: MemoryCallContext,
    input: MemoryRequest<'cancel'>,
  ): Promise<MemoryResult<'cancel'>>;
  /** Release the pending drafts of this Profile. */
  release(): void;
}

function draftKey(agent: string, conversationId: string) {
  return JSON.stringify([agent, conversationId]);
}

export function createMemoryDraftService(options: MemoryDraftServiceOptions): MemoryDraftService {
  const { scope, snapshot } = options;
  const drafts = new Temporary<DraftSlot>();

  async function prepare(context: MemoryCallContext, input: MemoryRequest<'prepare'>) {
    return protect(async () => {
      const { agentInstanceId, conversationId, bindingId, bindingVersion, text } =
        MemoryRequestSchemas.prepare.parse(input);
      scope.authorize(context, agentInstanceId, conversationId);
      const binding = scope.binding(context, { bindingId, bindingVersion });
      const access = scope.access(context, binding, conversationId, 'remember');
      const key = draftKey(agentInstanceId, conversationId);
      drafts.delete(key);
      const pending = { ...lifetime(scope.now()) };
      drafts.put(key, pending, access.valid);
      const { revision } = await access.probe();
      access.check();
      if (drafts.get(key) !== pending) reject('conflict');
      const time = lifetime(scope.now());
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
        accessibleAgentInstanceIds: snapshot
          .all()
          .filter((row) => sameDestination(row, binding))
          .map((row) => row.agentInstanceId),
      });
      drafts.put(
        key,
        {
          ...time,
          draft: {
            ...time,
            binding,
            conversationId,
            generation: access.generation,
            revision,
            value,
          },
        },
        access.valid,
      );
      return { status: 'ok' as const, value: structuredClone(value) };
    });
  }

  /** Take the exact draft of this Agent and conversation. Nothing is left behind. */
  function consume(context: MemoryCallContext, request: MemoryRequest<'confirm'>) {
    const { agentInstanceId, conversationId, draftId } = request;
    scope.authorize(context, agentInstanceId, conversationId);
    const key = draftKey(agentInstanceId, conversationId);
    const binding = scope.binding(context, request);
    const draft = drafts.get(key).draft;
    if (!draft || draft.value.draftId !== draftId || draft.binding !== binding)
      reject('unauthorized');
    drafts.delete(key);
    checkTime(draft, scope.now());
    return draft;
  }

  async function confirm(context: MemoryCallContext, input: MemoryRequest<'confirm'>) {
    return protect(async () => {
      const draft = consume(context, MemoryRequestSchemas.confirm.parse(input));
      const { binding, conversationId, revision, value } = draft;
      const access = scope.access(context, binding, conversationId, 'remember', draft);
      const { provider } = await access.probe();
      // Recheck that the live owner still owns the conversation after the async probe.
      if (context.verifyWriteScope && !(await access.call(context.verifyWriteScope)))
        reject('unauthorized');
      access.check();
      // Nothing after dispatch may imply rollback when the adapter loses the outcome.
      try {
        const result = await access.call(() =>
          provider.remember!({
            signal: access.signal,
            draftId: value.draftId,
            text: value.text,
            expectedRevision: revision,
          }),
        );
        access.check();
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
    });
  }

  async function cancel(context: MemoryCallContext, input: MemoryRequest<'cancel'>) {
    return protect(async () => {
      consume(context, MemoryRequestSchemas.cancel.parse(input));
      return { status: 'ok' as const, value: null };
    });
  }

  return { prepare, confirm, cancel, release: () => drafts.release() };
}
