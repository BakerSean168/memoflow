import { expect, it } from 'vitest';
import { AcpDriver } from './acp-driver';
it('does not publish ACP thought chunks as public summaries', () => {
  const driver = new AcpDriver({} as never, '/tmp');
  const internal = driver as unknown as {
    sessionId: string;
    notification(value: unknown): void;
    queue: { append: (...args: unknown[]) => void };
  };
  internal.sessionId = 'mock-session-1';
  const seen: unknown[] = [];
  internal.queue.append = (...args) => {
    seen.push(args);
  };
  internal.notification({
    sessionId: 'mock-session-1',
    update: {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'weighing it' },
    },
  });
  expect(seen).toEqual([]);
  internal.notification({
    sessionId: 'mock-session-1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after plan' } },
  });
  expect(seen).toEqual([['after plan', false]]);
});

it('settles queued text and running tools before delivering a provider failure', async () => {
  const { NativeItemStream } = await import('./native-item-stream');
  const stream = new NativeItemStream();
  stream.push({ type: 'activity', toolCallId: 'read-1', label: 'Read', state: 'running' });
  stream.push({ type: 'delta', content: 'partial reply' });
  const failure = new Error('provider failed');
  stream.fail(failure);
  const seen: import('./native-events').NativeAgentEvent[] = [];
  await expect(
    (async () => {
      for await (const event of stream) seen.push(event);
    })(),
  ).rejects.toBe(failure);
  expect(
    seen.filter((event) => event.type === 'item.completed').map((event) => event.item.status),
  ).toEqual(['failed', 'failed']);
  expect(seen.filter((event) => event.type === 'item.delta')).toHaveLength(1);
});
