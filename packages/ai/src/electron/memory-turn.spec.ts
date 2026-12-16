import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { ok } from '@memoflow/transport-contracts/result';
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
const sourceId = 'local.markdown';
const memoryReceipt = {
  status: 'delivered' as const,
  items: [{ status: 'delivered' as const, sourceId, truncated: false }],
};
const startedEvent = {
  eventId: 'run-1:1',
  runId: 'run-1',
  conversationId: 'conversation',
  sequence: 1,
  createdAt: 1,
  type: 'assistant.run.started' as const,
  data: {},
};
const completedEvent = {
  eventId: 'run-1:2',
  runId: 'run-1',
  conversationId: 'conversation',
  sequence: 2,
  createdAt: 2,
  type: 'assistant.run.completed' as const,
  data: { content: 'done' },
};

function createSender(id = 7) {
  return Object.assign(new EventEmitter(), {
    id,
    send: vi.fn(),
    isDestroyed: () => false,
  });
}

function createContext(): IElectronModuleContext {
  return {
    auth: {
      requireRequestContext: vi.fn(async () => ({ identityId: 'identity-1' })),
    },
  } as unknown as IElectronModuleContext;
}

function createInstance(localAgentRuntime: Record<string, unknown>) {
  return {
    providerManagement: {},
    assistantConversation: {},
    knowledge: {},
    evaluationOperations: {},
    conversationAttentionPort: null,
    conversationEvents: null,
    workflowRuntime: null,
    localAgentRuntime,
    agentRegistry: { list: vi.fn(), execute: vi.fn() },
    start: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as AITransportModuleInstance;
}

function createMessageCommand(memoryRefs?: unknown) {
  return {
    type: 'message',
    runtimeKind: 'local_agent',
    conversationId: 'conversation',
    content: 'hello',
    surface: 'desktop',
    ...(memoryRefs === undefined ? {} : { memoryRefs }),
  };
}

describe('AI Electron memory turn transport', () => {
  let moduleDef: ReturnType<typeof createAIElectronModule>;
  let captured: unknown[];

  beforeEach(async () => {
    captured = [];
    const dispatchMessage = vi.fn(async function* (input: unknown) {
      captured.push(input);
      yield startedEvent;
      yield completedEvent;
    });
    const instance = createInstance({ dispatchMessage });
    moduleDef = createAIElectronModule({ instance });
    await moduleDef.register(createContext());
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

  it('forwards selected memory refs once and omits the field for legacy callers', async () => {
    const start = mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_START)!;
    const sender = createSender();
    expect(
      await start(
        { sender },
        { streamId: 'stream-1', command: createMessageCommand([ref]) },
      ),
    ).toEqual(ok(null));
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(2));
    expect(
      await start(
        { sender },
        { streamId: 'stream-2', command: createMessageCommand() },
      ),
    ).toEqual(ok(null));
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(4));

    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      identityId: 'identity-1',
      conversationId: 'conversation',
      memoryRefs: [ref],
    });
    expect(captured[1]).not.toHaveProperty('memoryRefs');
  });

  it('rejects forged memory refs and private payload fields before runtime dispatch', async () => {
    const start = mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_START)!;
    const sender = createSender();
    for (const command of [
      createMessageCommand(['C:\\memory.md']),
      createMessageCommand([{ ref, path: 'C:\\memory.md' }]),
      { ...createMessageCommand([ref]), memoryContent: 'private' },
    ]) {
      expect(await start({ sender }, { streamId: 'bad-stream', command })).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    expect(captured).toEqual([]);
  });

  it('projects receipts onto events without leaking private fields', async () => {
    const dispatchMessage = vi.fn(async function* () {
      yield startedEvent;
      yield {
        ...completedEvent,
        data: {
          content: 'done',
          memoryReceipt,
          memoryContent: 'secret excerpt',
          path: 'C:\\secret\\memory.md',
        },
      };
    });
    await moduleDef.destroy?.();
    moduleDef = createAIElectronModule({ instance: createInstance({ dispatchMessage }) });
    await moduleDef.register(createContext());
    const sender = createSender();
    const result = await mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_START)!(
      { sender },
      { streamId: 'receipt-stream', command: createMessageCommand([ref]) },
    );
    expect(result).toEqual(ok(null));
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(2));
    const sent = sender.send.mock.calls.map((call) => call[1]) as Array<{
      event: { type: string; data: Record<string, unknown> };
    }>;
    expect(sent[1]!.event.data).toEqual({ content: 'done', memoryReceipt });
    expect(JSON.stringify(sent)).not.toContain('secret excerpt');
    expect(JSON.stringify(sent)).not.toContain('C:\\\\secret');
  });

  it('fails closed when a receipt carries private fields instead of forwarding it', async () => {
    const dispatchMessage = vi.fn(async function* () {
      yield startedEvent;
      yield {
        ...completedEvent,
        data: {
          content: 'done',
          memoryReceipt: {
            status: 'delivered',
            items: [{ status: 'delivered', sourceId, truncated: false, text: 'secret excerpt' }],
          },
        },
      };
    });
    await moduleDef.destroy?.();
    moduleDef = createAIElectronModule({ instance: createInstance({ dispatchMessage }) });
    await moduleDef.register(createContext());
    const sender = createSender();
    await mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_START)!(
      { sender },
      { streamId: 'bad-receipt-stream', command: createMessageCommand([ref]) },
    );
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(2));
    const payloads = sender.send.mock.calls.map((call) => call[1]);
    expect(JSON.stringify(payloads)).not.toContain('secret excerpt');
    const channels = sender.send.mock.calls.map((call) => call[0]);
    expect(channels[0]).toBe('ai:runtime:assistant:event');
    expect(channels[1]).toBe('ai:runtime:assistant:error');
  });

  it('projects history receipts while keeping legacy messages compatible', async () => {
    const legacy = {
      id: 'message-old',
      conversationId: 'conversation',
      role: 'assistant',
      content: 'old reply',
      attachments: [],
      createdAt: 1,
    };
    const withReceipt = {
      id: 'message-new',
      conversationId: 'conversation',
      role: 'assistant',
      content: 'new reply',
      attachments: [],
      memoryReceipt,
      createdAt: 2,
    };
    const listMessages = vi.fn(async () => ({
      conversationId: 'conversation',
      messages: [legacy, withReceipt],
    }));
    await moduleDef.destroy?.();
    moduleDef = createAIElectronModule({ instance: createInstance({ listMessages }) });
    await moduleDef.register(createContext());
    const handler = mocks.handlers.get(AIChannels.RUNTIME_ASSISTANT_HISTORY)!;
    expect(
      await handler(undefined, {
        runtimeKind: 'local_agent',
        conversationId: 'conversation',
      }),
    ).toEqual(ok({ conversationId: 'conversation', messages: [legacy, withReceipt] }));

    listMessages.mockResolvedValueOnce({
      conversationId: 'conversation',
      messages: [
        {
          ...withReceipt,
          memoryReceipt: {
            status: 'delivered',
            items: [{ status: 'delivered', sourceId, truncated: false, text: 'secret excerpt' }],
          },
        },
      ],
    } as never);
    const rejected = await handler(undefined, {
      runtimeKind: 'local_agent',
      conversationId: 'conversation',
    });
    expect(rejected).toMatchObject({ ok: false });
    expect(JSON.stringify(rejected)).not.toContain('secret excerpt');
  });
});
