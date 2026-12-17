import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  AIChannels,
  ElectronAuthResolutionError,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import {
  MemoryRequestSchemas,
  MemoryResultSchemas,
  MemoryServiceSettingsRequestSchemas,
  MemoryServiceSettingsResultSchemas,
  type MemoryOperation,
  type MemoryRequest,
  type MemoryResult,
  type MemoryServiceSettingsRequest,
  type MemoryServiceSettingsResult,
} from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import type { MemoryServicePort } from '../server/application/ports/memory.port';
import type { AITransportModuleInstance } from '../server/infrastructure';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const handle = vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    if (handlers.has(channel)) throw new Error(`second handler: ${channel}`);
    handlers.set(channel, handler);
  });
  const removeHandler = vi.fn((channel: string) => handlers.delete(channel));
  return { handlers, handle, removeHandler };
});

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle, removeHandler: mocks.removeHandler },
}));

import { createAIElectronModule } from './index';

const ref = 'mem_67559be1-0914-4dbc-a15d-f51f378bccf9';
const agent = { agentInstanceId: 'work' };
const target = {
  bindingId: 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4',
  bindingVersion: 3,
};
const conversation = { conversationId: 'conversation' };
const turn = { ...agent, ...target, ...conversation };
const validity = { issuedAt: 1000, expiresAt: 1000 + 5 * 60_000 };
const sourceId = 'local.markdown';
const text = 'Prefer compact reports';
const draftId = 'ef634632-f727-45a1-8728-fefc6ed0b692';

const results: { [K in MemoryOperation]: MemoryResult<K> } = {
  discover: { status: 'ok', value: { sources: [], bindings: [] } },
  select: {
    status: 'ok',
    value: {
      selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
      displayName: 'Notes.md',
      ...validity,
    },
  },
  bind: {
    status: 'ok',
    value: {
      ...agent,
      ...target,
      access: 'read',
      defaultWrite: false,
      sourceId,
      displayName: 'Notes',
      state: 'active',
    },
  },
  revoke: { status: 'ok', value: null },
  preview: {
    status: 'ok',
    value: {
      ...turn,
      ...validity,
      sourceId,
      items: [{ ref, text, tokenCount: 4, truncated: false }],
    },
  },
  prepare: {
    status: 'ok',
    value: {
      ...turn,
      draftId,
      ...validity,
      sourceId,
      displayName: 'Project',
      text,
      scope: 'profile',
      accessibleAgentInstanceIds: ['work'],
    },
  },
  confirm: { status: 'saved', sourceId, ...target },
  cancel: { status: 'ok', value: null },
};

const requests: { [K in MemoryOperation]: MemoryRequest<K> } = {
  discover: { ...agent },
  select: { ...agent, sourceId },
  bind: {
    ...agent,
    sourceId,
    access: 'read',
    defaultWrite: false,
    input: { kind: 'text', text },
  },
  revoke: { ...agent, ...target },
  preview: { ...turn, operation: 'search', query: 'reports' },
  prepare: { ...turn, text },
  confirm: { ...turn, draftId },
  cancel: { ...turn, draftId },
};

type ServiceMock = { [K in MemoryOperation]: ReturnType<typeof vi.fn> };

function createMemoryService(): ServiceMock {
  return {
    discover: vi.fn(async () => results.discover),
    select: vi.fn(async () => results.select),
    bind: vi.fn(async () => results.bind),
    revoke: vi.fn(async () => results.revoke),
    preview: vi.fn(async () => results.preview),
    prepare: vi.fn(async () => results.prepare),
    confirm: vi.fn(async () => results.confirm),
    cancel: vi.fn(async () => results.cancel),
  };
}

function createFakeInstance() {
  const agentRegistry = {
    list: vi.fn(async () => ({
      instances: [
        {
          instanceId: 'work',
          legacyConnectionId: 'work-uuid',
          driver: 'codex',
          name: 'Work',
          accentColor: '#6469da',
          enabled: true,
          revision: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      bindings: [],
    })),
    execute: vi.fn(async (_owner: string, command: { action?: string }) =>
      command.action === 'conversation_selection'
        ? { agentInstanceId: 'work', providerId: null, modelId: null }
        : null,
    ),
  };
  const localAgentRuntime = {
    listConversations: vi.fn(async () => [{ id: 'conversation', connectionId: 'work-uuid' }]),
    dispatchMessage: vi.fn(async function* () {
      yield {
        eventId: 'run-1:2',
        runId: 'run-1',
        conversationId: 'conversation',
        sequence: 2,
        createdAt: 2,
        type: 'assistant.run.completed' as const,
        data: { content: 'done' },
      };
    }),
  };
  const providerManagement = {
    getCapabilities: vi.fn(async () => ok(null as never)),
    getProviderCatalog: vi.fn(async () => ok([] as never)),
    probeProviderConnection: vi.fn(async () => ok(null as never)),
    testProviderOnboardingModel: vi.fn(async () => ok(null as never)),
    commitProviderOnboarding: vi.fn(async () => ok(null as never)),
    probeProviderReplacement: vi.fn(async () => ok(null as never)),
    commitProviderReplacement: vi.fn(async () => ok(null as never)),
    listProviders: vi.fn(async () => ok([] as never)),
    getProvider: vi.fn(async () => ok(null as never)),
    updateProvider: vi.fn(async () => ok(null as never)),
    deleteProvider: vi.fn(async () => ok(null as never)),
    testConnection: vi.fn(async () => ok(null as never)),
    setDefaultProvider: vi.fn(async () => ok(null as never)),
    refreshProviderModels: vi.fn(async () => ok(null as never)),
  };
  const assistantConversation = {
    createConversation: vi.fn(async () => ok(null as never)),
    updateConversation: vi.fn(async () => ok(null as never)),
    listConversations: vi.fn(async () => ok({ data: [], total: 0 } as never)),
    getConversation: vi.fn(async () => ok(null as never)),
    deleteConversation: vi.fn(async () => ok(null as never)),
  };
  const knowledge = {
    queryKnowledge: vi.fn(async () => ok(null as never)),
    expandKnowledge: vi.fn(async () => ok(null as never)),
    reindexKnowledge: vi.fn(async () => ok(null as never)),
  };
  const evaluationOperations = {
    queryAnalytics: vi.fn(async () => ok(null as never)),
    getEvaluationOverview: vi.fn(async () => ok(null as never)),
  };
  const instance = {
    providerManagement,
    assistantConversation,
    knowledge,
    evaluationOperations,
    conversationAttentionPort: null,
    conversationEvents: null,
    workflowRuntime: null,
    localAgentRuntime,
    agentRegistry,
    start: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as AITransportModuleInstance;
  return { instance, agentRegistry, localAgentRuntime };
}

type Sender = EventEmitter & {
  id: number;
  isDestroyed: () => boolean;
  send: ReturnType<typeof vi.fn>;
};

function createSender(id = 7, destroyed = false): Sender {
  const sender = Object.assign(new EventEmitter(), {
    id,
    send: vi.fn(),
    isDestroyed: () => destroyed,
  });
  return sender;
}

function createContext(identityId = 'identity-1'): IElectronModuleContext {
  return {
    auth: {
      requireRequestContext: vi.fn(async () => ({ identityId })),
    },
  } as unknown as IElectronModuleContext;
}

function createClient(
  sender: Sender,
  override?: Partial<Omit<IResultIpcClient, 'invoke'>> & {
    invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
  },
): IResultIpcClient {
  return {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      const handler = mocks.handlers.get(channel);
      if (!handler) return fail({ code: 'INTERNAL_ERROR', message: 'Missing handler' });
      return await handler({ sender }, ...args);
    }),
    ...override,
  } as unknown as IResultIpcClient;
}

type EnvelopeClient = {
  [K in MemoryOperation]: (
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ) => Promise<MemoryResult<K>>;
};

/**
 * Contract mirror of the renderer client envelope. This server-tier spec
 * cannot import the client-tier package; the real client pins the same
 * envelope shape in packages/ai-client/src/memory-client.spec.ts.
 */
function createEnvelopeClient(ipc: IResultIpcClient): EnvelopeClient {
  let sequence = 0;
  const invoke = async <K extends MemoryOperation>(
    operation: K,
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ): Promise<MemoryResult<K>> => {
    const parsed = MemoryRequestSchemas[operation].safeParse(request);
    if (!parsed.success) {
      throw Object.assign(new Error('Invalid memory request'), { code: 'VALIDATION_ERROR' });
    }
    if (signal?.aborted) return { status: 'cancelled' } as MemoryResult<K>;
    sequence += 1;
    const requestId = `envelope-${sequence}`;
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<MemoryResult<K>>((resolve) => {
          onAbort = () => {
            void Promise.resolve(ipc.invoke(AIChannels.MEMORY_ABORT, { requestId })).catch(
              () => undefined,
            );
            resolve({ status: 'cancelled' } as MemoryResult<K>);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : undefined;
    const invokePromise = (async (): Promise<MemoryResult<K>> => {
      let response: { ok: boolean; data?: unknown; error?: { code?: string } };
      try {
        response = (await ipc.invoke(AIChannels.MEMORY_OPERATION, {
          requestId,
          operation,
          request: parsed.data,
        })) as typeof response;
      } catch {
        return { status: 'failed' } as MemoryResult<K>;
      }
      if (response.ok) {
        const result = MemoryResultSchemas[operation].safeParse(response.data);
        if (!result.success) {
          throw Object.assign(new Error('Memory response failed protocol validation'), {
            code: 'AI_MEMORY_PROTOCOL_ERROR',
          });
        }
        return result.data as MemoryResult<K>;
      }
      switch (response.error?.code) {
        case 'AUTH_REQUIRED':
        case 'AUTH_RESTORING':
        case 'UNAUTHORIZED':
        case 'FORBIDDEN':
          return { status: 'unauthorized' } as MemoryResult<K>;
        case 'SERVICE_UNAVAILABLE':
        case 'NOT_SUPPORTED':
          return { status: 'unavailable' } as MemoryResult<K>;
        case 'CONFLICT':
          return { status: 'conflict' } as MemoryResult<K>;
        case 'ABORTED':
        case 'CANCELLED':
          return { status: 'cancelled' } as MemoryResult<K>;
        case 'VALIDATION_ERROR':
          throw Object.assign(new Error('Invalid memory request'), {
            code: 'VALIDATION_ERROR',
          });
        default:
          return { status: 'failed' } as MemoryResult<K>;
      }
    })();
    try {
      return abortPromise ? await Promise.race([invokePromise, abortPromise]) : await invokePromise;
    } finally {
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

describe('AI Electron memory IPC handlers', () => {
  let fake: ReturnType<typeof createFakeInstance>;
  let service: ServiceMock;
  let moduleDef: ReturnType<typeof createAIElectronModule>;
  let ctx: IElectronModuleContext;
  let sender: Sender;

  beforeEach(async () => {
    fake = createFakeInstance();
    service = createMemoryService();
    ctx = createContext();
    sender = createSender();
    moduleDef = createAIElectronModule({
      instance: fake.instance,
      memory: { service: service as unknown as MemoryServicePort, profileId: 'profile-a' },
    });
    await moduleDef.register(ctx);
  });

  afterEach(async () => {
    try {
      await moduleDef.destroy?.();
    } catch {
      /* tested separately */
    }
    mocks.handlers.clear();
    vi.clearAllMocks();
  });

  it('round-trips every operation through the client with host-derived call context', async () => {
    const ipc = createClient(sender);
    const client = createEnvelopeClient(ipc);
    for (const operation of Object.keys(requests) as MemoryOperation[]) {
      const request = requests[operation];
      const result = await (
        client[operation] as (request: unknown) => Promise<MemoryResult<MemoryOperation>>
      )(request);
      expect(result).toEqual(results[operation]);
    }
    for (const operation of Object.keys(requests) as MemoryOperation[]) {
      expect(service[operation]).toHaveBeenCalledTimes(1);
      expect(service[operation].mock.calls[0]![0]).toEqual({
        profileId: 'profile-a',
        identityId: 'identity-1',
        agentInstanceId: 'work',
        agentKey: 'work-uuid',
        ...(operation === 'confirm' ? { verifyWriteScope: expect.any(Function) } : {}),
        signal: expect.any(AbortSignal),
      });
      expect(service[operation].mock.calls[0]![1]).toEqual(
        MemoryRequestSchemas[operation].parse(requests[operation]),
      );
    }
    expect(fake.agentRegistry.list).toHaveBeenCalledWith('identity-1');
    expect(fake.localAgentRuntime.listConversations).toHaveBeenCalledWith('identity-1');
  });

  it('keeps local cancellation and identity out of the IPC envelope', async () => {
    const ipc = createClient(sender);
    const client = createEnvelopeClient(ipc);
    await client.discover(requests.discover);
    const call = vi.mocked(ipc.invoke).mock.calls[0]!;
    expect(call[0]).toBe(AIChannels.MEMORY_OPERATION);
    const envelope = call[1] as Record<string, unknown>;
    expect(envelope).toEqual({
      requestId: expect.any(String),
      operation: 'discover',
      request: { agentInstanceId: 'work' },
    });
    expect(JSON.stringify(call)).not.toContain('signal');
    expect(JSON.stringify(call)).not.toContain('identityId');
  });

  it('rejects forged identity, private fields and malformed envelopes before calling the service', async () => {
    const handler = mocks.handlers.get(AIChannels.MEMORY_OPERATION)!;
    for (const payload of [
      {
        requestId: 'forged-1',
        operation: 'discover',
        request: { agentInstanceId: 'work', identityId: 'attacker' },
      },
      {
        requestId: 'forged-2',
        operation: 'discover',
        request: { agentInstanceId: 'work' },
        identityId: 'attacker',
      },
      {
        requestId: 'forged-3',
        operation: 'bind',
        request: {
          ...requests.bind,
          input: {
            kind: 'selection',
            selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
            path: 'C:\\notes.md',
          },
        },
      },
      {
        requestId: 'forged-4',
        operation: 'preview',
        request: { ...requests.preview, path: 'C:\\notes.md' },
      },
    ]) {
      expect(await handler({ sender }, payload)).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    for (const operation of Object.keys(service) as MemoryOperation[]) {
      expect(service[operation]).not.toHaveBeenCalled();
    }

    const ipc = createClient(sender);
    const client = createEnvelopeClient(ipc);
    await expect(
      client.discover({ ...requests.discover, identityId: 'attacker' } as never),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it('fails closed on expired references, permission denial and write-unknown outcomes', async () => {
    service.preview.mockResolvedValueOnce({ status: 'expired' });
    service.confirm.mockResolvedValueOnce({ status: 'unknown' });
    const client = createEnvelopeClient(createClient(sender));
    await expect(client.preview(requests.preview)).resolves.toEqual({ status: 'expired' });
    await expect(client.confirm(requests.confirm)).resolves.toEqual({ status: 'unknown' });

    service.bind.mockResolvedValueOnce({ status: 'unauthorized' });
    await expect(client.bind(requests.bind)).resolves.toEqual({ status: 'unauthorized' });

    vi.mocked(ctx.auth.requireRequestContext).mockRejectedValueOnce(
      new ElectronAuthResolutionError('AUTH_REQUIRED'),
    );
    await expect(client.discover(requests.discover)).resolves.toEqual({
      status: 'unauthorized',
    });
  });

  it('verifies the Agent instance and conversation scope before any service call', async () => {
    const client = createEnvelopeClient(createClient(sender));
    fake.agentRegistry.list.mockResolvedValueOnce({
      instances: [
        {
          instanceId: 'work',
          driver: 'codex',
          name: 'Work',
          accentColor: '#6469da',
          enabled: false,
          legacyConnectionId: 'work-uuid',
          revision: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      bindings: [],
    });
    await expect(client.discover(requests.discover)).resolves.toEqual({ status: 'unauthorized' });
    expect(service.discover).not.toHaveBeenCalled();

    fake.agentRegistry.list.mockResolvedValueOnce({ instances: [], bindings: [] });
    await expect(client.preview(requests.preview)).resolves.toEqual({ status: 'unauthorized' });
    expect(service.preview).not.toHaveBeenCalled();

    fake.localAgentRuntime.listConversations.mockResolvedValueOnce([]);
    await expect(client.preview(requests.preview)).resolves.toEqual({ status: 'unauthorized' });
    expect(service.preview).not.toHaveBeenCalled();

    fake.agentRegistry.execute.mockResolvedValueOnce({
      agentInstanceId: 'other',
      providerId: null,
      modelId: null,
    });
    await expect(client.preview(requests.preview)).resolves.toEqual({ status: 'unauthorized' });
    expect(service.preview).not.toHaveBeenCalled();

    await expect(client.preview(requests.preview)).resolves.toEqual(results.preview);
    expect(service.preview).toHaveBeenCalledTimes(1);
  });

  it('validates service responses and maps malformed or disconnected transports safely', async () => {
    service.select.mockResolvedValueOnce({
      status: 'ok',
      value: {
        selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
        displayName: 'Notes.md',
        ...validity,
        path: 'C:\\secret\\notes.md',
      },
    } as never);
    const raw = await mocks.handlers.get(AIChannels.MEMORY_OPERATION)!(
      { sender },
      { requestId: 'bad-result', operation: 'select', request: requests.select },
    );
    expect(raw).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(JSON.stringify(raw)).not.toContain('secret');

    service.select.mockResolvedValueOnce({
      status: 'ok',
      value: {
        selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
        displayName: 'Notes.md',
        ...validity,
        path: 'C:\\secret\\notes.md',
      },
    } as never);
    const client = createEnvelopeClient(createClient(sender));
    await expect(client.select(requests.select)).resolves.toEqual({ status: 'failed' });

    const disconnected = createEnvelopeClient(
      createClient(sender, {
        invoke: vi.fn(async () => fail({ code: 'INTERNAL_ERROR', message: 'IPC disconnected' })),
      }),
    );
    await expect(disconnected.discover(requests.discover)).resolves.toEqual({ status: 'failed' });

    const throwing = createEnvelopeClient(
      createClient(sender, {
        invoke: vi.fn(async () => {
          throw new Error('bridge lost');
        }),
      }),
    );
    await expect(throwing.discover(requests.discover)).resolves.toEqual({ status: 'failed' });

    const malformed = createEnvelopeClient(
      createClient(sender, {
        invoke: vi.fn(async () => ok({ status: 'ok', value: { private: 'secret' } })),
      }),
    );
    await expect(malformed.discover(requests.discover)).rejects.toMatchObject({
      code: 'AI_MEMORY_PROTOCOL_ERROR',
    });
  });

  it('aborts an in-flight service call from the client signal and tracks request ownership', async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    service.preview.mockImplementationOnce(async (context: { signal: AbortSignal }) => {
      started();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'cancelled' };
    });
    const ipc = createClient(sender);
    const client = createEnvelopeClient(ipc);
    const controller = new AbortController();
    const pending = client.preview(requests.preview, controller.signal);
    await startedPromise;
    controller.abort();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    await vi.waitFor(() =>
      expect(ipc.invoke).toHaveBeenCalledWith(AIChannels.MEMORY_ABORT, {
        requestId: expect.any(String),
      }),
    );
    const operationEnvelope = vi
      .mocked(ipc.invoke)
      .mock.calls.find((call) => call[0] === AIChannels.MEMORY_OPERATION)?.[1] as {
      requestId: string;
    };
    const abortEnvelope = vi
      .mocked(ipc.invoke)
      .mock.calls.find((call) => call[0] === AIChannels.MEMORY_ABORT)?.[1] as {
      requestId: string;
    };
    expect(abortEnvelope.requestId).toBe(operationEnvelope.requestId);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('rejects cross-window abort, aborts on sender destroy and cleans listeners', async () => {
    let releaseService!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseService = resolve;
    });
    service.preview.mockImplementationOnce(async (context: { signal: AbortSignal }) => {
      await Promise.race([
        release,
        new Promise<void>((resolve) => {
          if (context.signal.aborted) resolve();
          else context.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      return { status: 'cancelled' };
    });
    const operation = mocks.handlers.get(AIChannels.MEMORY_OPERATION)!;
    const abort = mocks.handlers.get(AIChannels.MEMORY_ABORT)!;
    const pending = operation(
      { sender },
      { requestId: 'request-1', operation: 'preview', request: requests.preview },
    );
    await vi.waitFor(() => expect(service.preview).toHaveBeenCalledTimes(1));
    const context = service.preview.mock.calls[0]![0] as { signal: AbortSignal };
    const otherWindow = createSender(8);
    expect(await abort({ sender: otherWindow }, { requestId: 'request-1' })).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    });
    expect(context.signal.aborted).toBe(false);
    expect(await abort({ sender }, { requestId: 'request-1' })).toEqual(ok({ accepted: true }));
    expect(context.signal.aborted).toBe(true);
    releaseService();
    await expect(pending).resolves.toEqual(ok({ status: 'cancelled' }));
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(await abort({ sender }, { requestId: 'request-1' })).toEqual(ok({ accepted: false }));

    service.preview.mockImplementationOnce(async (input: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) resolve();
        else input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'cancelled' };
    });
    let destroyed = false;
    const closingSender = createSender(9, destroyed);
    const closing = operation(
      { sender: closingSender },
      { requestId: 'request-2', operation: 'preview', request: requests.preview },
    );
    await vi.waitFor(() => expect(service.preview).toHaveBeenCalledTimes(2));
    const closingContext = service.preview.mock.calls[1]![0] as { signal: AbortSignal };
    destroyed = true;
    closingSender.emit('destroyed');
    expect(closingContext.signal.aborted).toBe(true);
    await expect(closing).resolves.toEqual(ok({ status: 'cancelled' }));
    expect(closingSender.listenerCount('destroyed')).toBe(0);
  });

  it('invalidates pending and captured handlers on destroy and keeps the next Profile isolated', async () => {
    let releaseService!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseService = resolve;
    });
    service.preview.mockImplementationOnce(async (context: { signal: AbortSignal }) => {
      await Promise.race([
        release,
        new Promise<void>((resolve) => {
          if (context.signal.aborted) resolve();
          else context.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      return { status: 'cancelled' };
    });
    const oldOperation = mocks.handlers.get(AIChannels.MEMORY_OPERATION)!;
    const pending = oldOperation(
      { sender },
      { requestId: 'request-1', operation: 'preview', request: requests.preview },
    );
    await vi.waitFor(() => expect(service.preview).toHaveBeenCalledTimes(1));
    const context = service.preview.mock.calls[0]![0] as { signal: AbortSignal };
    await moduleDef.destroy?.();
    expect(context.signal.aborted).toBe(true);
    releaseService();
    await expect(pending).resolves.toEqual(ok({ status: 'cancelled' }));

    expect(
      await oldOperation(
        { sender },
        { requestId: 'request-2', operation: 'discover', request: requests.discover },
      ),
    ).toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE' } });
    expect(service.discover).not.toHaveBeenCalled();

    const nextService = createMemoryService();
    const nextSender = createSender(12);
    const next = createAIElectronModule({
      instance: createFakeInstance().instance,
      memory: {
        service: nextService as unknown as MemoryServicePort,
        profileId: 'profile-b',
      },
    });
    await next.register(createContext('identity-2'));
    const client = createEnvelopeClient(createClient(nextSender));
    await expect(client.discover(requests.discover)).resolves.toEqual(results.discover);
    expect(nextService.discover).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'profile-b', identityId: 'identity-2' }),
      requests.discover,
    );
    await next.destroy?.();
  });

  it('reports unavailable without a service or Profile while legacy chat still starts', async () => {
    await moduleDef.destroy?.();
    const withoutService = createAIElectronModule({ instance: fake.instance });
    await withoutService.register(createContext());
    const client = createEnvelopeClient(createClient(createSender()));
    await expect(client.discover(requests.discover)).resolves.toEqual({ status: 'unavailable' });
    const start = mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_START)!;
    const command = {
      type: 'message',
      runtimeKind: 'local_agent',
      conversationId: 'conversation',
      content: 'hello',
      surface: 'desktop',
    };
    expect(
      await start({ sender: createSender(20) }, { streamId: 'legacy-stream', command }),
    ).toEqual(ok(null));
    await withoutService.destroy?.();
    await vi.waitFor(() => expect(mocks.handlers.has(AIChannels.MEMORY_OPERATION)).toBe(false));

    const withoutProfile = createAIElectronModule({
      instance: fake.instance,
      memory: {
        service: createMemoryService() as unknown as MemoryServicePort,
        profileId: () => null,
      },
    });
    await withoutProfile.register(createContext());
    const profileClient = createEnvelopeClient(createClient(createSender()));
    await expect(profileClient.discover(requests.discover)).resolves.toEqual({
      status: 'unavailable',
    });
    await withoutProfile.destroy?.();
  });

  it('handles the external memory service settings channel with host-derived scope', async () => {
    await moduleDef.destroy?.();
    let currentProfile = 'profile-a';
    const port = {
      list: vi.fn(
        async (
          context: {
            profileId: string;
            identityId: string;
            signal: AbortSignal;
            requestKey: string;
          },
          request: MemoryServiceSettingsRequest<'list'>,
        ): Promise<MemoryServiceSettingsResult<'list'>> => {
          MemoryServiceSettingsRequestSchemas.list.parse(request);
          void context;
          return {
            status: 'ok',
            value: {
              descriptions: [],
              services: [],
            },
          };
        },
      ),
      save: vi.fn(async () => ({ status: 'conflict' as const })),
      remove: vi.fn(async () => ({ status: 'ok', value: null })),
      probe: vi.fn(async () => ({
        status: 'ok' as const,
        value: {
          status: 'ok' as const,
          capabilities: { search: true as const },
          tools: [],
          destinationLabel: 'https://m.example.test',
          verifiedAt: 1,
        },
      })),
      bind: vi.fn(async () => ({ status: 'unavailable' as const })),
      unbind: vi.fn(async () => ({ status: 'ok' as const, value: null })),
    };
    const withSettings = createAIElectronModule({
      instance: fake.instance,
      memory: {
        service: service as unknown as MemoryServicePort,
        profileId: () => currentProfile,
        services: { port: port as never, profileId: () => currentProfile },
      },
    });
    await withSettings.register(createContext());
    const invoke = createClient(createSender());
    const call = async <K extends keyof typeof MemoryServiceSettingsRequestSchemas>(
      operation: K,
      request: unknown,
    ) => {
      const response = (await invoke.invoke(AIChannels.MEMORY_SERVICE_SETTINGS, {
        operation,
        request,
      })) as { ok: boolean; data?: unknown; error?: { code?: string } };
      expect(response.ok).toBe(true);
      const parsed = MemoryServiceSettingsResultSchemas[operation].safeParse(response.data);
      expect(parsed.success).toBe(true);
      return parsed.data;
    };

    await expect(call('list', {})).resolves.toEqual({
      status: 'ok',
      value: { descriptions: [], services: [] },
    });
    expect(port.list).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'profile-a', identityId: 'identity-1' }),
      {},
    );
    const probe = await call('probe', {
      serviceId: 'external.mnemosyne',
      endpoint: 'https://m.example.test/mcp',
      bank: 'b1',
    });
    expect(probe).toMatchObject({ status: 'ok', value: { status: 'ok' } });
    expect(JSON.stringify(probe)).not.toContain('identityId');
    // A forged operation name or request shape fails validation before the port.
    const forged = (await invoke.invoke(AIChannels.MEMORY_SERVICE_SETTINGS, {
      operation: 'nope',
      request: {},
    })) as { ok: boolean; error?: { code?: string } };
    expect(forged).toEqual(expect.objectContaining({ ok: false }));
    expect(forged.error?.code).toBe('VALIDATION_ERROR');
    const forgedProbe = (await invoke.invoke(AIChannels.MEMORY_SERVICE_SETTINGS, {
      operation: 'probe',
      request: { serviceId: 'x', endpoint: 'ftp://bad', bank: 'b1' },
    })) as { ok: boolean; error?: { code?: string } };
    expect(forgedProbe.error?.code).toBe('VALIDATION_ERROR');
    expect(port.probe).toHaveBeenCalledTimes(1);

    // A Profile switch mid-flight withholds the old result.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    port.list.mockImplementationOnce(async () => {
      await gate;
      return { status: 'ok', value: { descriptions: [], services: [] } };
    });
    const pending = invoke.invoke(AIChannels.MEMORY_SERVICE_SETTINGS, {
      operation: 'list',
      request: {},
    }) as Promise<{ ok: boolean; error?: { code?: string } }>;
    await vi.waitFor(() => expect(port.list).toHaveBeenCalledTimes(2));
    currentProfile = 'profile-b';
    release();
    await expect(pending).resolves.toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
      }),
    );
    await withSettings.destroy?.();
  });

  it('fails closed on the settings channel when no settings port is wired', async () => {
    const invoke = createClient(createSender());
    const response = (await invoke.invoke(AIChannels.MEMORY_SERVICE_SETTINGS, {
      operation: 'list',
      request: {},
    })) as { ok: boolean; error?: { code?: string } };
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('requires a unique native owner even without a conversation selection', async () => {
    fake.agentRegistry.execute.mockResolvedValue(null);
    fake.localAgentRuntime.listConversations.mockResolvedValueOnce([
      { id: 'conversation', connectionId: 'other-uuid' },
    ]);
    const client = createEnvelopeClient(createClient(sender));
    expect(await client.preview(requests.preview)).toEqual({ status: 'unauthorized' });
    expect(service.preview).not.toHaveBeenCalled();
    expect(await client.preview(requests.preview)).toEqual(results.preview);
  });

  it('withholds a preview if the conversation changes Agent while reading', async () => {
    service.preview.mockImplementationOnce(async () => {
      fake.agentRegistry.execute.mockResolvedValueOnce({
        agentInstanceId: 'personal',
        providerId: null,
        modelId: null,
      });
      return results.preview;
    });
    const client = createEnvelopeClient(createClient(sender));
    await expect(client.preview(requests.preview)).resolves.toEqual({ status: 'unauthorized' });
  });

  it('withholds results when the Profile changes mid-flight but keeps a saved write outcome', async () => {
    await moduleDef.destroy?.();
    let currentProfile = 'profile-a';
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    service.preview.mockImplementationOnce(async () => {
      await previewGate;
      return results.preview;
    });
    let releaseConfirm!: () => void;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    service.confirm.mockImplementationOnce(async () => {
      await confirmGate;
      return results.confirm;
    });
    const switching = createAIElectronModule({
      instance: fake.instance,
      memory: {
        service: service as unknown as MemoryServicePort,
        profileId: () => currentProfile,
      },
    });
    await switching.register(createContext());
    const client = createEnvelopeClient(createClient(createSender()));

    const preview = client.preview(requests.preview);
    await vi.waitFor(() => expect(service.preview).toHaveBeenCalledTimes(1));
    currentProfile = 'profile-b';
    releasePreview();
    await expect(preview).resolves.toEqual({ status: 'unavailable' });

    currentProfile = 'profile-a';
    const confirm = client.confirm(requests.confirm);
    await vi.waitFor(() => expect(service.confirm).toHaveBeenCalledTimes(1));
    currentProfile = 'profile-b';
    releaseConfirm();
    await expect(confirm).resolves.toEqual(results.confirm);
    await switching.destroy?.();
  });
});
