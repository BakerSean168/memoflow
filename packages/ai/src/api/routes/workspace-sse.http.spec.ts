import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import type {
  ConversationEventSource,
  ConversationChange,
} from '../../server/domain/repositories/conversation-events.port';
import { registerAIAssistantStreamRoutes } from './ai-assistant-stream.routes';
import { parseSSE } from '../../shared/parse-sse';

it('authenticates, replays committed conversation changes, rejects foreign cursors and cleans subscriptions', async () => {
  const changes: ConversationChange[] = [];
  const listeners = new Set<() => void>();
  const source: ConversationEventSource = {
    epoch: '550e8400-e29b-41d4-a716-446655440000',
    init: async () => {},
    head: async () => ({ first: 1, last: changes.length }),
    read: async (owner, after) =>
      owner === 'owner' ? changes.filter((c) => c.sequence > after) : [],
    snapshot: async () => [],
    subscribe: (wake) => {
      listeners.add(wake);
      return () => {
        listeners.delete(wake);
      };
    },
    dispose: async () => {},
  };
  const app = express();
  registerAIAssistantStreamRoutes(
    app,
    { attentionPort: null, conversationEvents: source },
    (req, _res, next) => {
      Object.assign(req, { user: { identityId: req.header('Authorization') } });
      next();
    },
  );
  const server = app.listen(0, '127.0.0.1');
  const controllers: AbortController[] = [];
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace/sse`;
    expect((await fetch(url)).status).toBe(401);
    expect(
      (await fetch(`${url}?cursor=${'x'.repeat(2049)}`, { headers: { Authorization: 'owner' } }))
        .status,
    ).toBe(400);
    const open = async (owner: string, cursor?: string) => {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(url, {
        headers: { Authorization: owner, ...(cursor ? { 'Last-Event-ID': cursor } : {}) },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const frames = parseSSE(response);
      return {
        controller,
        frames,
        next: async () => JSON.parse((await frames.next()).value!.data),
      };
    };
    const live = await open('owner');
    const ready = await live.next();
    expect(ready.type).toBe('stream.ready');
    changes.push({
      sequence: 1,
      eventId: 'change-1',
      resourceVersion: 1,
      data: { conversationId: 'thread', runtimeKind: 'builtin', conversation: null },
    });
    listeners.forEach((wake) => wake());
    expect(await live.next()).toMatchObject({ type: 'conversation.updated', resourceVersion: 1 });
    live.controller.abort();
    await live.frames.return();
    const replay = await open('owner', ready.cursor);
    expect((await replay.next()).type).toBe('stream.ready');
    expect((await replay.next()).type).toBe('conversation.updated');
    replay.controller.abort();
    await replay.frames.return();
    const foreign = await open('foreign', ready.cursor);
    expect(await foreign.next()).toMatchObject({
      type: 'stream.reset_required',
      reason: 'invalid',
    });
    await foreign.frames.return();
  } finally {
    controllers.forEach((c) => c.abort());
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(listeners.size).toBe(0);
}, 10000);
