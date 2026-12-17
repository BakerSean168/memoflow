import type { MemoryCapabilities } from '@memoflow/ai-contracts';
import { TextMemoryError } from './text-memory-errors';
import { TEXT_MEMORY_MAX_FILE_BYTES } from './text-memory-file-snapshot';
import { previewChunks, selectPreviewItem, selectPreviewItems } from './text-memory-preview';
import {
  appendPayload,
  isWellFormedText,
  TEXT_MEMORY_ENCODING,
  textRevision,
} from './text-memory-text';
import {
  exposeProvider,
  validConfirmedText,
  type MemoryProviderCore,
  type TextMemoryProvider,
  type TextMemoryReadResult,
} from './text-memory-port';

/**
 * In-memory plain-text memory provider (#1643 M06, split in #1668 M14).
 *
 * User text never goes through Markdown parsing: it is previewed by blank-line
 * paragraphs, so a line that looks like a heading is still plain content. Hosts
 * may inject `persist` for durable appends; the provider only advances its
 * revision after that commit succeeds, and reports `unknown` when the outcome
 * cannot be proven.
 */
export interface UserTextMemoryProviderOptions {
  readonly text: string;
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly persist?: (state: {
    readonly text: string;
    readonly revision: string;
  }) => void | Promise<void>;
}

export function createUserTextMemoryProvider(
  options: UserTextMemoryProviderOptions,
): TextMemoryProvider {
  const maxBytes = options.maxBytes ?? TEXT_MEMORY_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TextMemoryError('failed');
  if (typeof options.text !== 'string' || !isWellFormedText(options.text)) {
    throw new TextMemoryError('invalid_encoding');
  }
  if (Buffer.byteLength(options.text, TEXT_MEMORY_ENCODING) > maxBytes) {
    throw new TextMemoryError('too_large', maxBytes);
  }
  const core = new UserTextMemoryProviderCore({
    text: options.text,
    readOnly: options.readOnly === true,
    maxBytes,
    persist: options.persist,
  });
  return exposeProvider(core, options.readOnly === true);
}

class UserTextMemoryProviderCore implements MemoryProviderCore {
  private text: string;
  private revision: string;
  private readonly readOnly: boolean;
  private readonly maxBytes: number;
  private readonly persist:
    | ((state: { readonly text: string; readonly revision: string }) => void | Promise<void>)
    | undefined;
  private closing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(input: {
    text: string;
    readOnly: boolean;
    maxBytes: number;
    persist?:
      | ((state: { readonly text: string; readonly revision: string }) => void | Promise<void>)
      | undefined;
  }) {
    this.text = input.text;
    this.revision = textRevision(input.text);
    this.readOnly = input.readOnly;
    this.maxBytes = input.maxBytes;
    this.persist = input.persist;
  }

  private run<T>(operation: () => Promise<T>, unavailable: () => T): Promise<T> {
    if (this.closing) return Promise.resolve(unavailable());
    const next = this.queue.then(operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  probe(signal: AbortSignal) {
    return this.run<Awaited<ReturnType<MemoryProviderCore['probe']>>>(
      async () => {
        if (signal.aborted) return { status: 'cancelled' as const };
        const capabilities: MemoryCapabilities = this.readOnly
          ? { get: true }
          : { get: true, remember: true };
        return { status: 'ok' as const, capabilities, revision: this.revision };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  get(input: Parameters<MemoryProviderCore['get']>[0]): Promise<TextMemoryReadResult> {
    return this.run<TextMemoryReadResult>(
      async () => {
        if (input.signal.aborted) return { status: 'cancelled' as const };
        const chunks = previewChunks(this.text, 'text');
        if (input.itemId !== undefined) {
          const items = selectPreviewItem(chunks, input.itemId, input.limit, input.maxChars);
          if (!items) return { status: 'failed' as const };
          return { status: 'ok' as const, revision: this.revision, items };
        }
        return {
          status: 'ok' as const,
          revision: this.revision,
          items: selectPreviewItems(chunks, input.limit, input.maxChars),
        };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  remember(input: Parameters<MemoryProviderCore['remember']>[0]) {
    return this.run<Awaited<ReturnType<MemoryProviderCore['remember']>>>(
      async () => {
        if (input.signal.aborted) return { status: 'cancelled' as const };
        if (this.readOnly) return { status: 'unauthorized' as const };
        if (
          !validConfirmedText(input.text) ||
          typeof input.draftId !== 'string' ||
          !input.draftId
        ) {
          return { status: 'failed' as const };
        }
        if (this.revision !== input.expectedRevision) return { status: 'conflict' as const };
        const next = this.text + appendPayload(this.text, input.text);
        if (Buffer.byteLength(next, TEXT_MEMORY_ENCODING) > this.maxBytes) {
          return { status: 'failed' as const };
        }
        const revision = textRevision(next);
        if (this.persist) {
          try {
            await this.persist({ text: next, revision });
          } catch {
            return { status: 'unknown' as const };
          }
        }
        this.text = next;
        this.revision = revision;
        return { status: 'saved' as const, revision };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      await this.queue;
    })());
  }
}
