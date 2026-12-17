import { MemoryRefsSchema, type MemoryRef } from '@memoflow/ai-contracts';
import type {
  MemoryProviderPort,
  MemoryTurnContext,
  MemoryTurnItem,
  MemoryTurnPort,
} from '../application/ports/memory.port';
import { failure, reject } from './memory-lifetime';
import type { MemoryPreviewRecord, MemoryPreviewStore } from './memory-preview-service';
import type { MemoryScope } from './memory-scope';

export interface MemoryTurnServiceOptions {
  scope: MemoryScope;
  previews: MemoryPreviewStore;
}

/**
 * Turn delivery of previewed memory.
 *
 * This service never touches a provider itself: it consumes exactly the
 * previews the preview service produced, pins them to the current run and
 * rechecks the binding, the source generation and the destination revision
 * before the driver dispatch. A preview that was invalidated in the meantime
 * is omitted instead of replaced.
 */
export interface MemoryTurnService extends MemoryTurnPort {}

export function createMemoryTurnService(options: MemoryTurnServiceOptions): MemoryTurnService {
  const { scope, previews } = options;

  async function turn(
    context: MemoryTurnContext,
    refs: readonly MemoryRef[],
    previous?: readonly MemoryTurnItem[],
  ): Promise<readonly MemoryTurnItem[]> {
    if (!MemoryRefsSchema.safeParse(refs).success || !context.runId.trim()) {
      return refs.map((ref) => ({ ref, status: 'failed' as const }));
    }
    // Pin before the first await. Do a final synchronous pass for the whole batch:
    // a fast probe may have lost its grant while another destination was pending.
    const checks = new Map<
      MemoryPreviewRecord['binding'],
      Promise<{ provider: MemoryProviderPort; revision: string }>
    >();
    const outcomes = await Promise.all(
      refs.map(async (ref, index): Promise<() => MemoryTurnItem> => {
        const prior = previous?.[index];
        if (prior && prior.status !== 'resolved') return () => ({ ref, status: prior.status });
        try {
          scope.authorize(context, context.agentInstanceId, context.conversationId);
          const preview = previews.get(ref);
          const { binding, operation } = preview;
          const access = scope.access(context, binding, context.conversationId, operation, preview);
          if (previous ? preview.runId !== context.runId : preview.runId !== undefined)
            reject('unauthorized');
          preview.runId = context.runId;
          let probe = checks.get(binding);
          if (!probe) {
            probe = access.probe();
            checks.set(binding, probe);
          }
          const { revision, provider } = await probe;
          if (revision !== preview.revision || !provider[operation]) reject('conflict');
          return () => {
            access.check();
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
    resolve: (context, refs) => turn(context, refs),
    revalidate: (context, items) =>
      turn(
        context,
        items.map((item) => item.ref),
        items,
      ),
  };
}
