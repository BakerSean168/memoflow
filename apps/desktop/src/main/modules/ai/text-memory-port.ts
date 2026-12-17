import type { MemoryCapabilities, MemoryFailure } from '@memoflow/ai-contracts';
import { MEMORY_MAX_TEXT_CHARS } from '@memoflow/ai-contracts';
import type { MemoryProviderItem, MemoryProviderPort } from '@memoflow/ai/ports';
import { isWellFormedText } from './text-memory-text';

/**
 * Shared port shape for the built-in memory sources (#1668 M14).
 *
 * Both the file source and the plain-text source implement the same internal
 * core and are exposed through the same `MemoryProviderPort` adapter, so the
 * service never learns which one it is talking to. A read-only source omits
 * `remember` entirely instead of failing at call time.
 */
export type TextMemoryProvider = MemoryProviderPort & {
  close(): Promise<void>;
};

export type TextMemoryReadResult =
  | MemoryFailure
  | {
      status: 'ok';
      revision: string;
      items: readonly MemoryProviderItem[];
    };

export interface MemoryProviderCore {
  probe(signal: AbortSignal): Promise<
    | MemoryFailure
    | {
        status: 'ok';
        capabilities: MemoryCapabilities;
        revision: string;
      }
  >;
  get(input: {
    signal: AbortSignal;
    limit: number;
    maxChars: number;
    itemId?: string;
  }): Promise<TextMemoryReadResult>;
  remember(input: {
    signal: AbortSignal;
    text: string;
    expectedRevision: string;
    draftId: string;
  }): Promise<MemoryFailure | { status: 'saved'; revision: string } | { status: 'unknown' }>;
  close(): Promise<void>;
}

export function exposeProvider(core: MemoryProviderCore, readOnly: boolean): TextMemoryProvider {
  const base = {
    probe: (signal: AbortSignal) => core.probe(signal),
    get: (input: Parameters<MemoryProviderCore['get']>[0]) => core.get(input),
    close: () => core.close(),
  };
  return readOnly
    ? base
    : {
        ...base,
        remember: (input: Parameters<MemoryProviderCore['remember']>[0]) => core.remember(input),
      };
}

/** Confirmed text must be non-blank, within the contract budget and valid UTF-16. */
export function validConfirmedText(text: string): boolean {
  return (
    typeof text === 'string' &&
    text.trim().length > 0 &&
    text.length <= MEMORY_MAX_TEXT_CHARS &&
    isWellFormedText(text)
  );
}
