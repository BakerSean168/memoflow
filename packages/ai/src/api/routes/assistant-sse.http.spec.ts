import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantRuntimeEvent } from '@memoflow/ai-contracts';
import { registerAIRuntimeRoutes } from './ai-runtime.routes';

// Transport contract only: runtime/model/persistence semantics stay with their
// existing runtime and PostgreSQL suites; no synthetic runtime is product code.
const command = {
  type: 'message',
  surface: 'web',
  conversationId: 'thread',
  content: 'Hello',
  agentInstanceId: 'mastra',
  modelId: 'model-alpha',
};
const auth: RequestHandler = (req, res, next) => {
  const identityId = req.header('authorization')?.replace('Bearer ', '');
  if (identityId !== 'owner') {
    res.sendStatus(401);
    return;
  }
  Object.assign(req, { user: { identityId } });
  next();
};
function fixture(dispatch: Parameters<typeof registerAIRuntimeRoutes>[0]) {
  return express()
    .use(express.json())
    .use('/ai/runtime', registerAIRuntimeRoutes(dispatch, { auth }));
}
function runtime(
  dispatchMessage: NonNullable<Parameters<typeof registerAIRuntimeRoutes>[0]>['dispatchMessage'],
) {
  const unavailable = async (): Promise<never> => {
    throw new Error('unused in HTTP contract');
  };
  return {
    dispatchMessage,
    decideToolApproval: unavailable,
    answerToolSuspension: unavailable,
    listAskUserSuspensions: unavailable,
    cancelRun: () => false,
    listMessages: unavailable,
    deleteConversation: unavailable,
    summarizeUsage: unavailable,
  } as NonNullable<Parameters<typeof registerAIRuntimeRoutes>[0]>;
}

describe('Assistant SSE HTTP acceptance boundary', () => {
  it('rejects unauthenticated, malformed, forged-owner and Desktop-only commands before dispatch', async () => {
    const dispatch = vi.fn(async function* () {});
    const app = fixture(runtime(dispatch));
    expect((await request(app).post('/ai/runtime/assistant/sse').send(command)).status).toBe(401);
    for (const patch of [
      { content: undefined },
      { identityId: 'foreign' },
      { runtimeKind: 'local_agent' },
    ]) {
      expect(
        (
          await request(app)
            .post('/ai/runtime/assistant/sse')
            .set('authorization', 'Bearer owner')
            .send({ ...command, ...patch })
        ).status,
      ).toBe(400);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(
      (
        await request(fixture(null))
          .post('/ai/runtime/assistant/sse')
          .set('authorization', 'Bearer owner')
          .send(command)
      ).status,
    ).toBe(503);
  });

  it('streams validated frames in order with the authenticated owner and exact selected agent/model', async () => {
    const dispatch = vi.fn(async function* (input) {
      const base = {
        eventId: 'event-1',
        runId: 'run-1',
        conversationId: input.conversationId,
        sequence: 1,
        createdAt: 1,
      };
      yield {
        ...base,
        type: 'assistant.run.started',
        data: { modelId: input.modelId },
      } satisfies AssistantRuntimeEvent;
      yield {
        ...base,
        eventId: 'event-2',
        sequence: 2,
        type: 'assistant.message.delta',
        data: { content: 'Hello from model' },
      } satisfies AssistantRuntimeEvent;
      yield {
        ...base,
        eventId: 'event-3',
        sequence: 3,
        type: 'assistant.reasoning.delta',
        data: { content: 'Check the notes.' },
      } satisfies AssistantRuntimeEvent;
      yield {
        ...base,
        eventId: 'event-4',
        sequence: 4,
        type: 'assistant.activity',
        data: {
          activityType: 'tool',
          toolName: 'knowledge_search',
          toolCallId: 'call',
          category: 'read',
          risk: 'low',
          state: 'completed',
          detail: { kind: 'result', resultCount: 2 },
        },
      } satisfies AssistantRuntimeEvent;
    });
    const result = await request(fixture(runtime(dispatch)))
      .post('/ai/runtime/assistant/sse')
      .set('authorization', 'Bearer owner')
      .send(command);
    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toContain('text/event-stream');
    expect(result.headers['cache-control']).toContain('no-cache');
    expect(result.text.indexOf('assistant.run.started')).toBeLessThan(
      result.text.indexOf('assistant.message.delta'),
    );
    expect(result.text).toContain('Hello from model');
    expect(result.text).toContain('assistant.reasoning.delta');
    expect(result.text).toContain('Check the notes.');
    expect(result.text).toContain('"detail":{"kind":"result","resultCount":2}');
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        identityId: 'owner',
        conversationId: 'thread',
        agentInstanceId: 'mastra',
        modelId: 'model-alpha',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('returns reasoning and tool details through history while accepting legacy messages', async () => {
    const port = runtime(async function* () {});
    port.listMessages = vi.fn(async () => ({
      conversationId: 'thread',
      messages: [
        {
          id: 'old',
          conversationId: 'thread',
          role: 'assistant' as const,
          content: 'Old answer',
          createdAt: 1,
        },
        {
          id: 'new',
          conversationId: 'thread',
          role: 'assistant' as const,
          content: 'Answer',
          createdAt: 2,
          reasoning: 'Check the notes.',
          toolActivities: [
            {
              toolCallId: 'call',
              toolName: 'knowledge_search' as const,
              state: 'completed' as const,
              detail: { kind: 'result' as const, resultCount: 2 },
            },
          ],
        },
      ],
    }));
    const result = await request(fixture(port))
      .post('/ai/runtime/assistant/history')
      .set('authorization', 'Bearer owner')
      .send({ conversationId: 'thread' });
    expect(result.status).toBe(200);
    const messages = result.body.data.messages;
    expect(messages[0]).not.toHaveProperty('reasoning');
    expect(messages[0]).not.toHaveProperty('toolActivities');
    expect(messages[1]).toMatchObject({
      reasoning: 'Check the notes.',
      toolActivities: [{ detail: { kind: 'result', resultCount: 2 } }],
    });
    expect(port.listMessages).toHaveBeenCalledWith({
      identityId: 'owner',
      conversationId: 'thread',
    });
  });

  it('sanitizes runtime failures and rejects malformed runtime events without leaking private details', async () => {
    for (const dispatch of [
      async function* () {
        throw new Error('provider-key-PRIVATE /internal/owner.db');
      },
      async function* () {
        yield {
          type: 'assistant.message.delta',
          data: { secret: 'PRIVATE' },
        } as unknown as AssistantRuntimeEvent;
      },
    ]) {
      const result = await request(fixture(runtime(dispatch)))
        .post('/ai/runtime/assistant/sse')
        .set('authorization', 'Bearer owner')
        .send(command);
      expect(result.status).toBe(200);
      expect(result.text).toContain('event: error');
      expect(result.text).toContain('AI_RUNTIME_TRANSPORT_ERROR');
      expect(result.text).not.toContain('PRIVATE');
      expect(result.text).not.toContain('/internal/owner.db');
    }
  });
});
