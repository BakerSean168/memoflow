import {
  MemoryRequestSchemas,
  MemoryResultSchemas,
  MemoryServiceSettingsRequestSchemas,
  MemoryServiceSettingsResultSchemas,
  type MemoryFailure,
  type MemoryOperation,
  type MemoryRequest,
  type MemoryResult,
  type MemoryServiceSettingsOperation,
  type MemoryServiceSettingsRequest,
  type MemoryServiceSettingsResult,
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

/**
 * External MCP memory service settings port (#1673, M19). One narrow channel
 * carries every settings operation; the request is validated before IPC and
 * the response is validated against the strict public DTO.
 */
export type MemoryServiceSettingsClient = {
  [K in MemoryServiceSettingsOperation]: (
    request: MemoryServiceSettingsRequest<K>,
    signal?: AbortSignal,
  ) => Promise<MemoryServiceSettingsResult<K>>;
};

/** Combined memory port consumed by Settings → AI → Memory. */
export type MemorySettingsSurfaceClient = MemoryClient & {
  readonly serviceSettings: MemoryServiceSettingsClient;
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

export function createMemoryIpcClient(ipc: IResultIpcClient): MemorySettingsSurfaceClient {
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
    serviceSettings: createMemoryIpcServiceSettingsClient(ipc),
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

function parseMemoryServiceRequest<K extends MemoryServiceSettingsOperation>(
  operation: K,
  request: MemoryServiceSettingsRequest<K>,
): MemoryServiceSettingsRequest<K> {
  const schema = MemoryServiceSettingsRequestSchemas[operation] as unknown as z.ZodType<
    MemoryServiceSettingsRequest<K>
  >;
  const parsed = schema.safeParse(request);
  if (!parsed.success) {
    throw createResultClientError('Invalid memory service request', 'VALIDATION_ERROR');
  }
  return parsed.data;
}

function parseMemoryServiceResult<K extends MemoryServiceSettingsOperation>(
  operation: K,
  result: unknown,
): MemoryServiceSettingsResult<K> {
  const schema = MemoryServiceSettingsResultSchemas[operation] as unknown as z.ZodType<
    MemoryServiceSettingsResult<K>
  >;
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    throw createResultClientError(
      'Memory service response failed protocol validation',
      'AI_MEMORY_PROTOCOL_ERROR',
    );
  }
  return parsed.data;
}

function mapMemoryServiceIpcError(
  error: MemoryResultError | undefined,
): MemoryServiceSettingsResult<MemoryServiceSettingsOperation> | null {
  const code = typeof error?.code === 'string' ? error.code : '';
  switch (code) {
    case 'SERVICE_UNAVAILABLE':
    case 'NOT_SUPPORTED':
      return { status: 'unavailable' };
    case 'FORBIDDEN':
    case 'UNAUTHORIZED':
    case 'AUTH_REQUIRED':
    case 'AUTH_RESTORING':
      return { status: 'unauthorized' };
    case 'CONFLICT':
      return { status: 'conflict' };
    case 'VALIDATION_ERROR':
      return null;
    default:
      return { status: 'unavailable' };
  }
}

function createUnavailableMemoryServiceClient(): MemoryServiceSettingsClient {
  const unavailable = async <K extends MemoryServiceSettingsOperation>(
    operation: K,
    request: MemoryServiceSettingsRequest<K>,
    signal?: AbortSignal,
  ): Promise<MemoryServiceSettingsResult<K>> => {
    parseMemoryServiceRequest(operation, request);
    if (signal?.aborted) {
      return (
        operation === 'probe'
          ? { status: 'ok', value: { status: 'failed', reason: 'cancelled' } }
          : { status: 'unavailable' }
      ) as MemoryServiceSettingsResult<K>;
    }
    return { status: 'unavailable' } as MemoryServiceSettingsResult<K>;
  };
  return {
    list: (request, signal) => unavailable('list', request, signal),
    save: (request, signal) => unavailable('save', request, signal),
    remove: (request, signal) => unavailable('remove', request, signal),
    probe: (request, signal) => unavailable('probe', request, signal),
    bind: (request, signal) => unavailable('bind', request, signal),
    unbind: (request, signal) => unavailable('unbind', request, signal),
  };
}

export function createMemoryIpcServiceSettingsClient(
  ipc: IResultIpcClient,
): MemoryServiceSettingsClient {
  const invoke = async <K extends MemoryServiceSettingsOperation>(
    operation: K,
    request: MemoryServiceSettingsRequest<K>,
    signal?: AbortSignal,
  ): Promise<MemoryServiceSettingsResult<K>> => {
    const validated = parseMemoryServiceRequest(operation, request);
    if (signal?.aborted) {
      return (
        operation === 'probe'
          ? { status: 'ok', value: { status: 'failed', reason: 'cancelled' } }
          : { status: 'unavailable' }
      ) as MemoryServiceSettingsResult<K>;
    }
    let response: Result<unknown>;
    try {
      response = await ipc.invoke<unknown>(AIChannels.MEMORY_SERVICE_SETTINGS, {
        operation,
        request: validated,
      });
    } catch {
      return { status: 'unavailable' } as MemoryServiceSettingsResult<K>;
    }
    if (
      !response ||
      typeof response !== 'object' ||
      typeof (response as { ok?: unknown }).ok !== 'boolean'
    ) {
      throw createResultClientError(
        'Memory service response failed protocol validation',
        'AI_MEMORY_PROTOCOL_ERROR',
      );
    }
    if (!response.ok) {
      const mapped = mapMemoryServiceIpcError(response.error);
      if (!mapped) {
        throw createResultClientError(
          typeof response.error?.message === 'string'
            ? response.error.message
            : 'Invalid memory service request',
          'VALIDATION_ERROR',
        );
      }
      return mapped as MemoryServiceSettingsResult<K>;
    }
    return parseMemoryServiceResult(operation, response.data);
  };
  return {
    list: (request, signal) => invoke('list', request, signal),
    save: (request, signal) => invoke('save', request, signal),
    remove: (request, signal) => invoke('remove', request, signal),
    probe: (request, signal) => invoke('probe', request, signal),
    bind: (request, signal) => invoke('bind', request, signal),
    unbind: (request, signal) => invoke('unbind', request, signal),
  };
}

/**
 * Web/HTTP parity: the first version has no HTTP memory management surface.
 * Every operation reports unavailable explicitly and never sends refs or paths.
 */
export function createMemoryHttpClient(
  _httpClient?: IResultHttpClient,
): MemorySettingsSurfaceClient {
  return {
    ...createUnavailableMemoryClient(),
    serviceSettings: createUnavailableMemoryServiceClient(),
  };
}

/** Explicit unavailable client for hosts without Desktop memory capability. */
export function createMemoryUnavailableClient(): MemorySettingsSurfaceClient {
  return {
    ...createUnavailableMemoryClient(),
    serviceSettings: createUnavailableMemoryServiceClient(),
  };
}
