import {
  MemoryRequestSchemas,
  MemoryResultSchemas,
  type MemoryFailure,
  type MemoryOperation,
  type MemoryRequest,
  type MemoryResult,
} from '@memoflow/ai-contracts';
import { AIChannels } from '@memoflow/desktop-contracts';
import type { IResultHttpClient } from '@memoflow/http-client';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import type { Result } from '@memoflow/transport-contracts/result';
import type { z } from 'zod';
import { createResultClientError } from './infrastructure-client/adapters/result-client-error';
import { createStreamId } from './shared/create-stream-id';

/** Pass cancellation locally to the transport. Only the validated request crosses IPC. */
export type MemoryClient = {
  [K in MemoryOperation]: (
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ) => Promise<MemoryResult<K>>;
};

type MemoryResultError = {
  readonly code?: unknown;
  readonly message?: unknown;
};

function mapIpcError(error: MemoryResultError | undefined): MemoryFailure | null {
  const code = typeof error?.code === 'string' ? error.code : '';
  switch (code) {
    case 'AUTH_REQUIRED':
    case 'AUTH_RESTORING':
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
      return { status: 'unauthorized' };
    case 'SERVICE_UNAVAILABLE':
    case 'NOT_SUPPORTED':
      return { status: 'unavailable' };
    case 'TIMEOUT':
      return { status: 'timeout' };
    case 'CONFLICT':
      return { status: 'conflict' };
    case 'ABORTED':
    case 'CANCELLED':
      return { status: 'cancelled' };
    case 'VALIDATION_ERROR':
      return null;
    default:
      return { status: 'failed' };
  }
}

function parseMemoryRequest<K extends MemoryOperation>(
  operation: K,
  request: MemoryRequest<K>,
): MemoryRequest<K> {
  const schema = MemoryRequestSchemas[operation] as unknown as z.ZodType<MemoryRequest<K>>;
  const parsed = schema.safeParse(request);
  if (!parsed.success) {
    throw createResultClientError('Invalid memory request', 'VALIDATION_ERROR');
  }
  return parsed.data;
}

function parseMemoryResult<K extends MemoryOperation>(
  operation: K,
  result: unknown,
): MemoryResult<K> {
  const schema = MemoryResultSchemas[operation] as unknown as z.ZodType<MemoryResult<K>>;
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    throw createResultClientError(
      'Memory response failed protocol validation',
      'AI_MEMORY_PROTOCOL_ERROR',
    );
  }
  return parsed.data;
}

export function createMemoryIpcClient(ipc: IResultIpcClient): MemoryClient {
  const invoke = async <K extends MemoryOperation>(
    operation: K,
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ): Promise<MemoryResult<K>> => {
    const validated = parseMemoryRequest(operation, request);
    if (signal?.aborted) return { status: 'cancelled' } as MemoryResult<K>;
    const requestId = createStreamId();
    // Once confirm crosses IPC, a lost reply cannot prove that no write happened.
    const interrupted = (status: MemoryFailure['status']) =>
      ({ status: operation === 'confirm' ? 'unknown' : status }) as MemoryResult<K>;
    let settled = false;
    let onAbort: (() => void) | undefined;
    let abortPromise: Promise<MemoryResult<K>> | undefined;
    const sendAbort = () => {
      try {
        void Promise.resolve(ipc.invoke(AIChannels.MEMORY_ABORT, { requestId })).catch(
          () => undefined,
        );
      } catch {
        /* The transport may already be gone. */
      }
    };
    if (signal) {
      abortPromise = new Promise<MemoryResult<K>>((resolve) => {
        onAbort = () => {
          if (settled) return;
          settled = true;
          sendAbort();
          resolve(interrupted('cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    const invokePromise = (async (): Promise<MemoryResult<K>> => {
      let response: Result<unknown>;
      try {
        response = await ipc.invoke<unknown>(AIChannels.MEMORY_OPERATION, {
          requestId,
          operation,
          request: validated,
        });
      } catch {
        return interrupted('failed');
      }
      if (
        !response ||
        typeof response !== 'object' ||
        typeof (response as { ok?: unknown }).ok !== 'boolean'
      ) {
        throw createResultClientError(
          'Memory response failed protocol validation',
          'AI_MEMORY_PROTOCOL_ERROR',
        );
      }
      if (!response.ok) {
        const mapped = mapIpcError(response.error);
        if (!mapped) {
          throw createResultClientError(
            typeof response.error?.message === 'string'
              ? response.error.message
              : 'Invalid memory request',
            'VALIDATION_ERROR',
          );
        }
        if (['failed', 'timeout', 'cancelled'].includes(mapped.status)) {
          return interrupted(mapped.status);
        }
        return mapped as MemoryResult<K>;
      }
      return parseMemoryResult(operation, response.data);
    })();
    try {
      if (!abortPromise) return await invokePromise;
      return await Promise.race([invokePromise, abortPromise]);
    } finally {
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  return {
    discover: (request, signal) => invoke('discover', request, signal),
    select: (request, signal) => invoke('select', request, signal),
    bind: (request, signal) => invoke('bind', request, signal),
    revoke: (request, signal) => invoke('revoke', request, signal),
    preview: (request, signal) => invoke('preview', request, signal),
    prepare: (request, signal) => invoke('prepare', request, signal),
    confirm: (request, signal) => invoke('confirm', request, signal),
    cancel: (request, signal) => invoke('cancel', request, signal),
  };
}

function createUnavailableMemoryClient(): MemoryClient {
  const unavailable = async <K extends MemoryOperation>(
    operation: K,
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ): Promise<MemoryResult<K>> => {
    parseMemoryRequest(operation, request);
    if (signal?.aborted) return { status: 'cancelled' } as MemoryResult<K>;
    return { status: 'unavailable' } as MemoryResult<K>;
  };
  return {
    discover: (request, signal) => unavailable('discover', request, signal),
    select: (request, signal) => unavailable('select', request, signal),
    bind: (request, signal) => unavailable('bind', request, signal),
    revoke: (request, signal) => unavailable('revoke', request, signal),
    preview: (request, signal) => unavailable('preview', request, signal),
    prepare: (request, signal) => unavailable('prepare', request, signal),
    confirm: (request, signal) => unavailable('confirm', request, signal),
    cancel: (request, signal) => unavailable('cancel', request, signal),
  };
}

/**
 * Web/HTTP parity: the first version has no HTTP memory management surface.
 * Every operation reports unavailable explicitly and never sends refs or paths.
 */
export function createMemoryHttpClient(_httpClient?: IResultHttpClient): MemoryClient {
  return createUnavailableMemoryClient();
}

/** Explicit unavailable client for hosts without Desktop memory capability. */
export function createMemoryUnavailableClient(): MemoryClient {
  return createUnavailableMemoryClient();
}
