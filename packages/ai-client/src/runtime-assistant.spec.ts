import { describe, expect, it, vi } from 'vitest';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import { ok } from '@memoflow/transport-contracts/result';
import type { IResultHttpClient } from '@memoflow/http-client';
import {
  AssistantRuntimeHttpClient,
  AssistantRuntimeIpcClient,
  type AssistantRuntimeMessageCommand,
} from './runtime-assistant';

function httpStub(overrides: Partial<IResultHttpClient> = {}): IResultHttpClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    stream: vi.fn(),
    ...overrides,
  };
}

function sse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function bridgeHarness() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const bridge = {
    invoke: vi.fn(),
    on: vi.fn((channel: string, callback: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(callback);
      listeners.set(channel, set);
    }),
    off: vi.fn((channel: string, callback: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(callback);
    }),
  };
  const emit = (channel: string, payload: unknown) => {
    for (const callback of listeners.get(channel) ?? []) callback(payload);
  };
  return { bridge, emit };
}

const command: AssistantRuntimeMessageCommand = {
  type: 'message',
  conversationId: 'conversation-1',
  content: 'hello',
  surface: 'web',
};

const normalizedCommand = {
  ...command,
  attachments: [],
  selectedEntities: [],
};

const started = {
  eventId: 'run-1:1',
  runId: 'run-1',
  conversationId: 'conversation-1',
  sequence: 1,
  createdAt: 1,
  type: 'assistant.run.started' as const,
  data: {},
};

const completed = {
  eventId: 'run-1:2',
  runId: 'run-1',
  conversationId: 'conversation-1',
  sequence: 2,
  createdAt: 2,
  type: 'assistant.run.completed' as const,
  data: { content: 'hello back' },
};

describe('AssistantRuntimeHttpClient', () => {
  it('reads and acknowledges only bounded durable attention over authenticated HTTP', async () => {
    const result = {
      conversationId: 'conv-1',
      runtimeKind: 'builtin' as const,
      state: 'done' as const,
      revision: 5,
      seenRevision: 0,
      runId: 'run-5',
      updatedAt: 1000,
    };
    const post = vi
      .fn()
      .mockResolvedValueOnce(ok({ items: [result] }))
      .mockResolvedValueOnce(ok({ acknowledged: true }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    await expect(client.listAttention(['conv-1'])).resolves.toEqual([result]);
    await expect(client.acknowledgeAttention('conv-1', 5)).resolves.toBe(true);
    expect(post).toHaveBeenNthCalledWith(1, '/ai/runtime/assistant/attention/list', {
      conversationIds: ['conv-1'],
      runtimeKind: 'builtin',
    });
    expect(post).toHaveBeenNthCalledWith(2, '/ai/runtime/assistant/attention/ack', {
      conversationId: 'conv-1',
      revision: 5,
      runtimeKind: 'builtin',
    });
    await expect(client.listAttention(['conv-1'], 'local_agent')).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
    await expect(client.acknowledgeAttention('conv-1', 5, 'local_agent')).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
  });

  it('loads authoritative history from the canonical runtime endpoint without identity payloads', async () => {
    const history = {
      conversationId: 'conversation-1',
      messages: [
        {
          id: 'message-1',
          conversationId: 'conversation-1',
          role: 'assistant' as const,
          content: 'persisted reply',
          attachments: [],
          createdAt: 1,
        },
      ],
    };
    const post = vi.fn().mockResolvedValue(ok(history));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));

    await expect(client.listMessages('conversation-1')).resolves.toEqual(history);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/history', {
      conversationId: 'conversation-1',
    });
    expect(JSON.stringify(post.mock.calls)).not.toContain('identityId');
  });

  it('rejects Desktop history cursors before issuing an HTTP request', async () => {
    const post = vi.fn();
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    await expect(client.listMessages('chat', 'local_agent', 99)).rejects.toThrow();
    await expect(client.listMessages('chat', 'builtin', 99)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('deletes the owner-scoped Mastra conversation through the canonical runtime endpoint', async () => {
    const post = vi.fn().mockResolvedValue(ok({ deleted: true }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));

    await expect(client.deleteConversation('conversation-1')).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/delete', {
      conversationId: 'conversation-1',
    });
    expect(JSON.stringify(post.mock.calls)).not.toContain('identityId');
  });

  it('streams only canonical runtime events and never adds identity to the command', async () => {
    const stream = vi
      .fn()
      .mockResolvedValue(
        sse([
          `event: runtime\ndata: ${JSON.stringify(started)}\n\n`,
          `event: runtime\ndata: ${JSON.stringify(completed)}\n\n`,
        ]),
      );
    const client = new AssistantRuntimeHttpClient(httpStub({ stream }));
    const events: unknown[] = [];

    await client.streamMessage(command, {
      onEvent: (event) => events.push(event),
    });

    expect(stream).toHaveBeenCalledWith(
      '/ai/runtime/assistant/sse',
      expect.objectContaining({ method: 'POST', body: normalizedCommand }),
    );
    expect(JSON.stringify(stream.mock.calls[0][1].body)).not.toContain('identityId');
    expect(events).toEqual([started, completed]);
  });

  it('rejects explicit memory references over HTTP instead of silently dropping them', async () => {
    const stream = vi.fn();
    const client = new AssistantRuntimeHttpClient(httpStub({ stream }));
    await expect(
      client.streamMessage(
        { ...command, memoryRefs: ['mem_67559be1-0914-4dbc-a15d-f51f378bccf9'] },
        {},
      ),
    ).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    expect(stream).not.toHaveBeenCalled();
  });

  it('keeps public memory receipts and legacy history while rejecting private receipt fields', async () => {
    const memoryReceipt = {
      status: 'delivered' as const,
      items: [{ status: 'delivered' as const, sourceId: 'local.markdown', truncated: false }],
    };
    const legacy = {
      id: 'message-old',
      conversationId: 'conversation-1',
      role: 'assistant' as const,
      content: 'old reply',
      attachments: [],
      createdAt: 1,
    };
    const withReceipt = {
      ...legacy,
      id: 'message-new',
      content: 'new reply',
      memoryReceipt,
      createdAt: 2,
    };
    const history = { conversationId: 'conversation-1', messages: [legacy, withReceipt] };
    const post = vi.fn().mockResolvedValue(ok(history));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    await expect(client.listMessages('conversation-1')).resolves.toEqual(history);

    post.mockResolvedValueOnce(
      ok({
        conversationId: 'conversation-1',
        messages: [
          {
            ...withReceipt,
            memoryReceipt: {
              status: 'delivered',
              items: [
                {
                  status: 'delivered',
                  sourceId: 'local.markdown',
                  truncated: false,
                  text: 'secret excerpt',
                },
              ],
            },
          },
        ],
      }),
    );
    const rejected = await client.listMessages('conversation-1').catch((error: unknown) => error);
    expect(rejected).toMatchObject({ code: 'AI_RUNTIME_PROTOCOL_ERROR' });
    expect(JSON.stringify(rejected)).not.toContain('secret excerpt');
  });

  it('strips private event data while preserving the public memory receipt', async () => {
    const memoryReceipt = {
      status: 'delivered' as const,
      items: [{ status: 'delivered' as const, sourceId: 'local.markdown', truncated: false }],
    };
    const eventWithReceipt = {
      ...completed,
      data: {
        ...completed.data,
        memoryReceipt,
        memoryContent: 'secret excerpt',
        path: 'C:\\secret\\memory.md',
      },
    };
    const stream = vi
      .fn()
      .mockResolvedValue(
        sse([
          `event: runtime\ndata: ${JSON.stringify(started)}\n\n`,
          `event: runtime\ndata: ${JSON.stringify(eventWithReceipt)}\n\n`,
        ]),
      );
    const client = new AssistantRuntimeHttpClient(httpStub({ stream }));
    const events: unknown[] = [];
    await client.streamMessage(command, { onEvent: (event) => events.push(event) });
    expect(events).toEqual([
      started,
      { ...completed, data: { content: 'hello back', memoryReceipt } },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret excerpt');
  });

  it('fails closed on unknown runtime frames and client identity injection', async () => {
    const unknownFrameClient = new AssistantRuntimeHttpClient(
      httpStub({
        stream: vi.fn().mockResolvedValue(sse(['event: private\ndata: {}\n\n'])),
      }),
    );
    await expect(unknownFrameClient.streamMessage(command, {})).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROTOCOL_ERROR',
    });

    const identityClient = new AssistantRuntimeHttpClient(httpStub());
    await expect(
      identityClient.streamMessage({ ...command, identityId: 'attacker' } as never, {}),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('answers native Ask User suspensions through the authenticated runtime endpoint', async () => {
    const post = vi.fn().mockResolvedValue(ok({ accepted: true, streamId: null }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    const command = {
      type: 'tool_answer' as const,
      conversationId: 'c',
      runId: 'r',
      toolCallId: 't',
      answer: 'choice-a',
    };
    await expect(client.answerToolSuspension(command)).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/answer', {
      ...command,
      action: 'answer',
    });
  });

  it('loads persisted pending Ask User prompts for an owned conversation', async () => {
    const pending = [
      {
        runId: 'r',
        toolCallId: 't',
        question: 'Choose',
        options: [{ label: 'A' }],
      },
    ];
    const post = vi.fn().mockResolvedValue(ok(pending));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    await expect(client.listAskUserSuspensions('c')).resolves.toEqual(pending);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/ask-user/pending', {
      conversationId: 'c',
    });
  });

  it('uses the canonical cancel command and returns the owner-scoped cancellation result', async () => {
    const post = vi.fn().mockResolvedValue(ok({ cancelled: true }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));

    await expect(client.cancelRun('run-1')).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/cancel', {
      type: 'cancel_run',
      runId: 'run-1',
    });
  });

  it('fails closed when the HTTP cancel result violates the runtime contract', async () => {
    const post = vi.fn().mockResolvedValue(ok({ cancelled: 'yes' }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));

    await expect(client.cancelRun('run-1')).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROTOCOL_ERROR',
    });
  });
});

describe('AssistantRuntimeIpcClient', () => {
  it('reads native and built-in attention through identity-free Desktop IPC contracts', async () => {
    const item = {
      conversationId: 'native-1',
      runtimeKind: 'local_agent' as const,
      state: 'approval' as const,
      revision: 7,
      seenRevision: 0,
      runId: 'native-run',
      updatedAt: 1000,
    };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(ok({ items: [item] }))
      .mockResolvedValueOnce(ok({ acknowledged: true }));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);
    await expect(client.listAttention(['native-1'], 'local_agent')).resolves.toEqual([item]);
    await expect(client.acknowledgeAttention('native-1', 7, 'local_agent')).resolves.toBe(true);
    expect(invoke).toHaveBeenNthCalledWith(1, AIChannels.RUNTIME_ASSISTANT_ATTENTION_LIST, {
      conversationIds: ['native-1'],
      runtimeKind: 'local_agent',
    });
    expect(invoke).toHaveBeenNthCalledWith(2, AIChannels.RUNTIME_ASSISTANT_ATTENTION_ACK, {
      conversationId: 'native-1',
      revision: 7,
      runtimeKind: 'local_agent',
    });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('identityId');
  });

  it('loads authoritative history over the canonical IPC request channel', async () => {
    const history = {
      conversationId: 'conversation-1',
      messages: [
        {
          id: 'message-1',
          conversationId: 'conversation-1',
          role: 'assistant' as const,
          content: 'persisted reply',
          attachments: [],
          createdAt: 1,
        },
      ],
    };
    const invoke = vi.fn(async () => ok(history));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);

    await expect(client.listMessages('conversation-1')).resolves.toEqual(history);
    expect(invoke).toHaveBeenCalledWith(AIChannels.RUNTIME_ASSISTANT_HISTORY, {
      conversationId: 'conversation-1',
    });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('identityId');
  });

  it('pages only local history over IPC without a caller-supplied identity', async () => {
    const history = { conversationId: 'chat', messages: [], olderBeforeCreatedAt: 42 };
    const invoke = vi.fn(async () => ok(history));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);
    await expect(client.listMessages('chat', 'local_agent', 99)).resolves.toEqual(history);
    expect(invoke).toHaveBeenCalledWith(AIChannels.RUNTIME_ASSISTANT_HISTORY, {
      conversationId: 'chat',
      runtimeKind: 'local_agent',
      beforeCreatedAt: 99,
    });
    await expect(client.listMessages('chat', 'builtin', 99)).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('deletes the owner-scoped Mastra conversation over the canonical IPC channel', async () => {
    const invoke = vi.fn(async () => ok({ deleted: true }));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);

    await expect(client.deleteConversation('conversation-1')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(AIChannels.RUNTIME_ASSISTANT_DELETE, {
      conversationId: 'conversation-1',
    });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('identityId');
  });

  it('forwards selected memory refs once over IPC and does not replay them on continuation', async () => {
    const memoryRef = 'mem_67559be1-0914-4dbc-a15d-f51f378bccf9';
    const { bridge, emit } = bridgeHarness();
    const invoke = vi.fn(
      async (channel: string, payload: { streamId?: string; command?: unknown }) => {
        if (channel === AIChannels.RUNTIME_ASSISTANT_START) {
          expect(JSON.stringify(payload.command)).not.toContain('identityId');
          void Promise.resolve().then(() => {
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: started,
            });
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: completed,
            });
          });
        }
        return ok(null);
      },
    );
    const client = new AssistantRuntimeIpcClient({
      invoke,
      getBridge: () => bridge,
    } as never);
    await client.streamMessage(
      { ...command, runtimeKind: 'local_agent', surface: 'desktop', memoryRefs: [memoryRef] },
      {},
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      AIChannels.RUNTIME_ASSISTANT_START,
      expect.objectContaining({
        command: expect.objectContaining({ memoryRefs: [memoryRef] }),
      }),
    );

    invoke.mockClear();
    let answerStreamId: string | undefined;
    invoke.mockImplementation(
      async (channel: string, payload: { streamId?: string; command?: unknown }) => {
        if (channel === AIChannels.RUNTIME_ASSISTANT_ANSWER) {
          expect(JSON.stringify(payload.command)).not.toContain('memoryRefs');
          answerStreamId = payload.streamId;
          void Promise.resolve().then(() =>
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: started,
            }),
          );
          return ok({ accepted: true, streamId: payload.streamId });
        }
        return ok(null);
      },
    );
    const answered = client.answerToolSuspension({
      type: 'tool_answer',
      runtimeKind: 'local_agent',
      conversationId: 'conversation-1',
      runId: 'run-1',
      toolCallId: 'tool-1',
      answer: 'A',
    });
    await vi.waitFor(() => expect(answerStreamId).toBeDefined());
    emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
      streamId: answerStreamId,
      event: completed,
    });
    await expect(answered).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the public receipt on IPC events and rejects private receipt fields', async () => {
    const memoryReceipt = {
      status: 'delivered' as const,
      items: [{ status: 'delivered' as const, sourceId: 'local.markdown', truncated: false }],
    };
    const eventWithReceipt = {
      ...completed,
      data: { ...completed.data, memoryReceipt, memoryText: 'secret excerpt' },
    };
    const { bridge, emit } = bridgeHarness();
    const invoke = vi.fn(async (_channel: string, payload: { streamId?: string }) => {
      void Promise.resolve().then(() => {
        emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
          streamId: payload.streamId,
          event: started,
        });
        emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
          streamId: payload.streamId,
          event: eventWithReceipt,
        });
      });
      return ok(null);
    });
    const client = new AssistantRuntimeIpcClient({
      invoke,
      getBridge: () => bridge,
    } as never);
    const events: unknown[] = [];
    await client.streamMessage(
      { ...command, runtimeKind: 'local_agent', surface: 'desktop' },
      { onEvent: (event) => events.push(event) },
    );
    expect(events).toEqual([
      started,
      { ...completed, data: { content: 'hello back', memoryReceipt } },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret excerpt');

    const badBridge = bridgeHarness();
    const badInvoke = vi.fn(async (_channel: string, payload: { streamId?: string }) => {
      void Promise.resolve().then(() => {
        badBridge.emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
          streamId: payload.streamId,
          event: started,
        });
        badBridge.emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
          streamId: payload.streamId,
          event: {
            ...completed,
            data: {
              ...completed.data,
              memoryReceipt: {
                status: 'delivered',
                items: [
                  {
                    status: 'delivered',
                    sourceId: 'local.markdown',
                    truncated: false,
                    text: 'secret excerpt',
                  },
                ],
              },
            },
          },
        });
      });
      return ok(null);
    });
    const badClient = new AssistantRuntimeIpcClient({
      invoke: badInvoke,
      getBridge: () => badBridge.bridge,
    } as never);
    await expect(
      badClient.streamMessage(
        { ...command, runtimeKind: 'local_agent', surface: 'desktop' },
        {},
      ),
    ).rejects.toMatchObject({ code: 'AI_RUNTIME_PROTOCOL_ERROR' });
  });

  it('subscribes to canonical push events and resolves only after a terminal runtime event', async () => {
    const { bridge, emit } = bridgeHarness();
    const invoke = vi.fn(
      async (channel: string, payload: { streamId?: string; command?: unknown }) => {
        if (channel === AIChannels.RUNTIME_ASSISTANT_START) {
          expect(JSON.stringify(payload.command)).not.toContain('identityId');
          void Promise.resolve().then(() => {
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: started,
            });
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: completed,
            });
          });
        }
        return ok(null);
      },
    );
    const client = new AssistantRuntimeIpcClient({
      invoke,
      getBridge: () => bridge,
    } as never);
    const events: unknown[] = [];

    await client.streamMessage(
      { ...command, surface: 'desktop' },
      { onEvent: (event) => events.push(event) },
    );

    expect(invoke).toHaveBeenCalledWith(
      AIChannels.RUNTIME_ASSISTANT_START,
      expect.objectContaining({
        command: { ...normalizedCommand, surface: 'desktop' },
      }),
    );
    expect(events).toEqual([started, completed]);
    expect(bridge.off).toHaveBeenCalledWith(
      AIStreamChannels.RUNTIME_ASSISTANT_EVENT,
      expect.any(Function),
    );
  });

  it('claims the answer over IPC and follows its background stream to the terminal event', async () => {
    const { bridge, emit } = bridgeHarness();
    let answerStreamId: string | undefined;
    const invoke = vi.fn(
      async (channel: string, payload: { streamId?: string; command?: unknown }) => {
        if (channel === AIChannels.RUNTIME_ASSISTANT_ANSWER) {
          expect(JSON.stringify(payload.command)).not.toContain('identityId');
          answerStreamId = payload.streamId;
          void Promise.resolve().then(() =>
            emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
              streamId: payload.streamId,
              event: started,
            }),
          );
          return ok({ accepted: true, streamId: payload.streamId });
        }
        return ok(null);
      },
    );
    const client = new AssistantRuntimeIpcClient({
      invoke,
      getBridge: () => bridge,
    } as never);
    const events: unknown[] = [];
    const answered = client.answerToolSuspension(
      {
        type: 'tool_answer',
        runtimeKind: 'local_agent',
        conversationId: 'conversation-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        answer: 'A',
      },
      { onEvent: (event) => events.push(event) },
    );
    await vi.waitFor(() => expect(events).toEqual([started]));
    let settled = false;
    void answered.then(() => {
      settled = true;
    });
    await Promise.resolve();
    // The answer invoke has returned, but the continuation stream is pending.
    expect(settled).toBe(false);
    emit(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, {
      streamId: answerStreamId,
      event: completed,
    });
    await expect(answered).resolves.toBe(true);
    expect(events).toEqual([started, completed]);
    expect(bridge.off).toHaveBeenCalledWith(
      AIStreamChannels.RUNTIME_ASSISTANT_EVENT,
      expect.any(Function),
    );
  });

  it('returns false without waiting for a stream when the answer did not claim the suspension', async () => {
    const { bridge } = bridgeHarness();
    const invoke = vi.fn(async () => ok({ accepted: false, streamId: null }));
    const client = new AssistantRuntimeIpcClient({
      invoke,
      getBridge: () => bridge,
    } as never);
    await expect(
      client.answerToolSuspension({
        type: 'tool_answer',
        runtimeKind: 'local_agent',
        conversationId: 'conversation-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        answer: 'A',
      }),
    ).resolves.toBe(false);
    expect(invoke).toHaveBeenCalledWith(AIChannels.RUNTIME_ASSISTANT_ANSWER, {
      streamId: expect.any(String),
      command: expect.objectContaining({ type: 'tool_answer' }),
    });
  });

  it('cancels by canonical runId command without exposing transport/session internals', async () => {
    const invoke = vi.fn(async () => ok({ cancelled: true }));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);

    await expect(client.cancelRun('run-1')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith(AIChannels.RUNTIME_ASSISTANT_CANCEL, {
      type: 'cancel_run',
      runId: 'run-1',
    });
  });

  it('fails closed when the IPC cancel result violates the runtime contract', async () => {
    const invoke = vi.fn(async () => ok({ cancelled: 'yes' }));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);

    await expect(client.cancelRun('run-1')).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROTOCOL_ERROR',
    });
  });
});

describe('Assistant tool approval transport parity', () => {
  const approval = {
    type: 'tool_approval' as const,
    conversationId: 'c',
    runId: 'r',
    toolCallId: 't',
    decision: 'decline' as const,
  };
  it('validates HTTP approval request and acknowledgement', async () => {
    const post = vi.fn(async () => ok({ accepted: true }));
    const client = new AssistantRuntimeHttpClient(httpStub({ post }));
    expect(await client.decideToolApproval(approval)).toBe(true);
    expect(post).toHaveBeenCalledWith('/ai/runtime/assistant/approval', approval);
    await expect(
      client.decideToolApproval({
        ...approval,
        identityId: 'foreign',
      } as never),
    ).rejects.toThrow();
    post.mockResolvedValueOnce(ok({ accepted: 'yes' }) as never);
    await expect(client.decideToolApproval(approval)).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROTOCOL_ERROR',
    });
  });
  it('validates equivalent IPC request and acknowledgement', async () => {
    const invoke = vi.fn(async () => ok({ accepted: false }));
    const client = new AssistantRuntimeIpcClient({ invoke } as never);
    expect(await client.decideToolApproval(approval)).toBe(false);
    expect(invoke).toHaveBeenCalledWith('ai:runtime:assistant:approval', approval);
    await expect(
      client.decideToolApproval({
        ...approval,
        decision: 'always_allow_category',
      } as never),
    ).rejects.toThrow();
    invoke.mockResolvedValueOnce(ok({ accepted: false, raw: 'private' }) as never);
    await expect(client.decideToolApproval(approval)).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROTOCOL_ERROR',
    });
  });
});
