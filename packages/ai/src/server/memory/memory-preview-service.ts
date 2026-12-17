import { randomUUID } from 'node:crypto';
import {
  MEMORY_MAX_ITEMS,
  MEMORY_MAX_TEXT_CHARS,
  MemoryPreviewSchema,
  MemoryRequestSchemas,
  type MemoryContextSection,
  type MemoryRequest,
  type MemoryResult,
} from '@memoflow/ai-contracts';
import type { MemoryCallContext } from '../application/ports/memory.port';
import { checkResult, lifetime, protect, reject, Temporary } from './memory-lifetime';
import type { MemoryScope, MemorySnapshot } from './memory-scope';

/** One previewed item, pinned to the binding and destination revision it came from. */
export interface MemoryPreviewRecord extends MemorySnapshot {
  operation: 'search' | 'get';
  section: MemoryContextSection;
  runId?: string;
}

/**
 * Read seam of the preview service. The turn delivery consumes exactly these
 * records, never the provider.
 */
export interface MemoryPreviewStore {
  get(ref: string): MemoryPreviewRecord;
}

export interface MemoryPreviewServiceOptions {
  scope: MemoryScope;
}

/**
 * Preview of one source, for one Agent and one conversation.
 *
 * A preview never touches the durable binding store: the body stays in the
 * pending store of this Profile, pinned to the binding, the source generation
 * and the destination revision. A rebind, a source rebuild, an expiry or a
 * Profile dispose drops the preview before it can be delivered.
 */
export interface MemoryPreviewService extends MemoryPreviewStore {
  preview(
    context: MemoryCallContext,
    input: MemoryRequest<'preview'>,
  ): Promise<MemoryResult<'preview'>>;
  /** Release the pending previews of this Profile. */
  release(): void;
}

export function createMemoryPreviewService(
  options: MemoryPreviewServiceOptions,
): MemoryPreviewService {
  const { scope } = options;
  const previews = new Temporary<MemoryPreviewRecord>();

  async function preview(context: MemoryCallContext, input: MemoryRequest<'preview'>) {
    return protect(async () => {
      const request = MemoryRequestSchemas.preview.parse(input);
      const { agentInstanceId, conversationId, bindingId, bindingVersion, operation } = request;
      scope.authorize(context, agentInstanceId, conversationId);
      const binding = scope.binding(context, request);
      const access = scope.access(context, binding, conversationId, operation);
      const { provider, revision } = await access.probe();
      const readOptions = {
        signal: access.signal,
        limit: MEMORY_MAX_ITEMS,
        maxChars: MEMORY_MAX_TEXT_CHARS,
      };
      const read = checkResult(
        await access.call(() =>
          request.operation === 'get'
            ? provider.get!(readOptions)
            : provider.search!({ ...readOptions, query: request.query }),
        ),
      );
      access.check();
      if (read.revision !== revision) reject('conflict');
      if (read.items.length > MEMORY_MAX_ITEMS) reject('failed');
      const time = lifetime(scope.now());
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
            generation: access.generation,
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
          access.valid,
        );
      }
      return { status: 'ok' as const, value };
    });
  }

  return {
    preview,
    get: (ref: string) => previews.get(ref),
    release: () => previews.release(),
  };
}
